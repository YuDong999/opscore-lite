package kubernetes

// 资源拓扑图: 把集群里"谁连谁"画成图 (Ingress → Service → Pod → PVC → PV → SC / Pod → Node,
// 以及 工作负载 → ReplicaSet → Pod、HPA → 工作负载、NetworkPolicy → Pod)。
//
// 设计: 只读, 用一遍 list 拿齐对象, 在内存里按 selector / ownerReference / 字段引用连边。
// 前端用 ReactFlow + dagre 渲染(与 dbmanager 的 ER 关系图同一套依赖)。

import (
	"context"
	"fmt"
	"sort"
	"strings"

	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
)

// TopoNode 拓扑图节点。
type TopoNode struct {
	ID     string `json:"id"`
	Kind   string `json:"kind"` // deployment/replicaset/pod/service/ingress/pvc/pv/storageclass/node/hpa/netpol/...
	Name   string `json:"name"`
	NS     string `json:"namespace,omitempty"`
	Status string `json:"status,omitempty"` // 如 Running / 2/2 / Ready
	Sub    string `json:"sub,omitempty"`    // 次要文字: 镜像/容量/角色/selector 等
	Labels   map[string]string `json:"labels,omitempty"`   // 对象 metadata.labels，前端用于内联展示与标签检索
	Selector map[string]string `json:"selector,omitempty"` // Service.spec.selector / 工作负载 spec.selector.matchLabels
}

// TopoEdge 拓扑图边。
type TopoEdge struct {
	Source string `json:"source"`
	Target string `json:"target"`
	Label  string `json:"label,omitempty"`
	Kind   string `json:"kind,omitempty"` // owns | selector | route | mount | bind | scale | policy
}

// TopoGraph 拓扑图数据。
type TopoGraph struct {
	Nodes []TopoNode `json:"nodes"`
	Edges []TopoEdge `json:"edges"`
}

// topoID 生成稳定 id: kind/ns/name (集群级资源 ns 为空)。
func topoID(kind, ns, name string) string { return kind + "/" + ns + "/" + name }

// Topology 构建指定集群(可选 namespace, 空=全量)的资源拓扑图。
func (m *Manager) Topology(ctx context.Context, clusterID, ns string) (*TopoGraph, error) {
	cs, err := m.clientsetFor(clusterID)
	if err != nil {
		return nil, err
	}
	nodes := map[string]*TopoNode{}
	edges := make([]TopoEdge, 0, 128)
	seenEdge := map[string]bool{}
	addNode := func(n TopoNode) {
		if n.ID == "" {
			return
		}
		if _, ok := nodes[n.ID]; !ok {
			nodes[n.ID] = &n
		}
	}
	addEdge := func(e TopoEdge) {
		if e.Source == "" || e.Target == "" || e.Source == e.Target {
			return
		}
		if _, ok := nodes[e.Source]; !ok {
			return
		}
		if _, ok := nodes[e.Target]; !ok {
			return
		}
		k := e.Source + "→" + e.Target + "|" + e.Kind
		if seenEdge[k] {
			return
		}
		seenEdge[k] = true
		edges = append(edges, e)
	}

	// ── 1) 对象清单 ───────────────────────────────────────────────
	deploys, _ := cs.AppsV1().Deployments(ns).List(ctx, metav1.ListOptions{})
	rsList, _ := cs.AppsV1().ReplicaSets(ns).List(ctx, metav1.ListOptions{})
	stsList, _ := cs.AppsV1().StatefulSets(ns).List(ctx, metav1.ListOptions{})
	dsList, _ := cs.AppsV1().DaemonSets(ns).List(ctx, metav1.ListOptions{})
	jobs, _ := cs.BatchV1().Jobs(ns).List(ctx, metav1.ListOptions{})
	cronjobs, _ := cs.BatchV1().CronJobs(ns).List(ctx, metav1.ListOptions{})
	pods, _ := cs.CoreV1().Pods(ns).List(ctx, metav1.ListOptions{})
	svcs, _ := cs.CoreV1().Services(ns).List(ctx, metav1.ListOptions{})
	ings, _ := cs.NetworkingV1().Ingresses(ns).List(ctx, metav1.ListOptions{})
	pvcs, _ := cs.CoreV1().PersistentVolumeClaims(ns).List(ctx, metav1.ListOptions{})
	pvs, _ := cs.CoreV1().PersistentVolumes().List(ctx, metav1.ListOptions{})
	scs, _ := cs.StorageV1().StorageClasses().List(ctx, metav1.ListOptions{})
	nodeList, _ := cs.CoreV1().Nodes().List(ctx, metav1.ListOptions{})
	hpas, _ := cs.AutoscalingV2().HorizontalPodAutoscalers(ns).List(ctx, metav1.ListOptions{})
	nps, _ := cs.NetworkingV1().NetworkPolicies(ns).List(ctx, metav1.ListOptions{})
	cms, _ := cs.CoreV1().ConfigMaps(ns).List(ctx, metav1.ListOptions{})
	secs, _ := cs.CoreV1().Secrets(ns).List(ctx, metav1.ListOptions{})
	sas, _ := cs.CoreV1().ServiceAccounts(ns).List(ctx, metav1.ListOptions{})
	epsList, _ := cs.DiscoveryV1().EndpointSlices(ns).List(ctx, metav1.ListOptions{})
	ics, _ := cs.NetworkingV1().IngressClasses().List(ctx, metav1.ListOptions{})

	// ── 2) 节点 ──────────────────────────────────────────────────
	for i := range deploys.Items {
		d := &deploys.Items[i]
		ready := d.Status.ReadyReplicas
		want := int32(0)
		if d.Spec.Replicas != nil {
			want = *d.Spec.Replicas
		}
		addNode(TopoNode{ID: topoID("deployment", d.Namespace, d.Name), Kind: "deployment", Name: d.Name, NS: d.Namespace,
			Status: fmt.Sprintf("%d/%d", ready, want), Sub: "Deployment", Labels: d.Labels, Selector: selectorMap(d.Spec.Selector)})
	}
	for i := range rsList.Items {
		r := &rsList.Items[i]
		ready := r.Status.ReadyReplicas
		want := int32(0)
		if r.Spec.Replicas != nil {
			want = *r.Spec.Replicas
		}
		addNode(TopoNode{ID: topoID("replicaset", r.Namespace, r.Name), Kind: "replicaset", Name: r.Name, NS: r.Namespace,
			Status: fmt.Sprintf("%d/%d", ready, want), Sub: "ReplicaSet", Labels: r.Labels, Selector: selectorMap(r.Spec.Selector)})
	}
	for i := range stsList.Items {
		s := &stsList.Items[i]
		want := int32(0)
		if s.Spec.Replicas != nil {
			want = *s.Spec.Replicas
		}
		addNode(TopoNode{ID: topoID("statefulset", s.Namespace, s.Name), Kind: "statefulset", Name: s.Name, NS: s.Namespace,
			Status: fmt.Sprintf("%d/%d", s.Status.ReadyReplicas, want), Sub: "StatefulSet", Labels: s.Labels, Selector: selectorMap(s.Spec.Selector)})
	}
	for i := range dsList.Items {
		d := &dsList.Items[i]
		addNode(TopoNode{ID: topoID("daemonset", d.Namespace, d.Name), Kind: "daemonset", Name: d.Name, NS: d.Namespace,
			Status: fmt.Sprintf("%d/%d", d.Status.NumberReady, d.Status.DesiredNumberScheduled), Sub: "DaemonSet", Labels: d.Labels, Selector: selectorMap(d.Spec.Selector)})
	}
	for i := range jobs.Items {
		j := &jobs.Items[i]
		addNode(TopoNode{ID: topoID("job", j.Namespace, j.Name), Kind: "job", Name: j.Name, NS: j.Namespace,
			Status: fmt.Sprintf("%d/%d", j.Status.Succeeded, j.Status.Active), Sub: "Job", Labels: j.Labels, Selector: selectorMap(j.Spec.Selector)})
	}
	for i := range cronjobs.Items {
		c := &cronjobs.Items[i]
		addNode(TopoNode{ID: topoID("cronjob", c.Namespace, c.Name), Kind: "cronjob", Name: c.Name, NS: c.Namespace,
			Status: c.Spec.Schedule, Sub: "CronJob", Labels: c.Labels})
	}
	for i := range pods.Items {
		p := &pods.Items[i]
		ready := 0
		for _, csn := range p.Status.ContainerStatuses {
			if csn.Ready {
				ready++
			}
		}
		sub := ""
		if len(p.Spec.Containers) > 0 {
			sub = p.Spec.Containers[0].Image
		}
		addNode(TopoNode{ID: topoID("pod", p.Namespace, p.Name), Kind: "pod", Name: p.Name, NS: p.Namespace,
			Status: fmt.Sprintf("%s %d/%d", p.Status.Phase, ready, len(p.Spec.Containers)), Sub: sub, Labels: p.Labels})
	}
	for i := range svcs.Items {
		s := &svcs.Items[i]
		if s.Spec.Type == corev1.ServiceTypeExternalName {
			addNode(TopoNode{ID: topoID("service", s.Namespace, s.Name), Kind: "service", Name: s.Name, NS: s.Namespace,
				Status: "ExternalName", Sub: s.Spec.ExternalName, Labels: s.Labels, Selector: s.Spec.Selector})
			continue
		}
		addNode(TopoNode{ID: topoID("service", s.Namespace, s.Name), Kind: "service", Name: s.Name, NS: s.Namespace,
			Status: string(s.Spec.Type), Sub: s.Spec.ClusterIP, Labels: s.Labels, Selector: s.Spec.Selector})
	}
	for i := range ings.Items {
		ing := &ings.Items[i]
		hosts := make([]string, 0, len(ing.Spec.Rules))
		for _, r := range ing.Spec.Rules {
			if r.Host != "" {
				hosts = append(hosts, r.Host)
			}
		}
		sub := strings.Join(hosts, ", ")
		if sub == "" {
			sub = ingressClassOf(ing)
		}
		addNode(TopoNode{ID: topoID("ingress", ing.Namespace, ing.Name), Kind: "ingress", Name: ing.Name, NS: ing.Namespace, Sub: sub, Labels: ing.Labels})
	}
	for i := range pvcs.Items {
		c := &pvcs.Items[i]
		cap := ""
		if q, ok := c.Status.Capacity[corev1.ResourceStorage]; ok {
			cap = q.String()
		}
		addNode(TopoNode{ID: topoID("pvc", c.Namespace, c.Name), Kind: "pvc", Name: c.Name, NS: c.Namespace,
			Status: string(c.Status.Phase), Sub: cap, Labels: c.Labels})
	}
	for i := range pvs.Items {
		v := &pvs.Items[i]
		cap := ""
		if q, ok := v.Spec.Capacity[corev1.ResourceStorage]; ok {
			cap = q.String()
		}
		addNode(TopoNode{ID: topoID("pv", "", v.Name), Kind: "pv", Name: v.Name,
			Status: string(v.Status.Phase), Sub: cap, Labels: v.Labels})
	}
	for i := range scs.Items {
		s := &scs.Items[i]
		addNode(TopoNode{ID: topoID("storageclass", "", s.Name), Kind: "storageclass", Name: s.Name, Sub: s.Provisioner})
	}
	for i := range nodeList.Items {
		n := &nodeList.Items[i]
		st := "NotReady"
		for _, c := range n.Status.Conditions {
			if c.Type == corev1.NodeReady && c.Status == corev1.ConditionTrue {
				st = "Ready"
			}
		}
		roles := make([]string, 0)
		for k := range n.Labels {
			if strings.HasPrefix(k, "node-role.kubernetes.io/") {
				roles = append(roles, strings.TrimPrefix(k, "node-role.kubernetes.io/"))
			}
		}
		sort.Strings(roles)
		addNode(TopoNode{ID: topoID("node", "", n.Name), Kind: "node", Name: n.Name, Status: st,
			Sub: strings.Join(roles, ",")})
	}
	for i := range hpas.Items {
		h := &hpas.Items[i]
		addNode(TopoNode{ID: topoID("hpa", h.Namespace, h.Name), Kind: "hpa", Name: h.Name, NS: h.Namespace,
			Status: fmt.Sprintf("%d→%d", derefInt32(h.Spec.MinReplicas), h.Spec.MaxReplicas),
			Sub:    h.Spec.ScaleTargetRef.Kind + "/" + h.Spec.ScaleTargetRef.Name})
	}
	for i := range nps.Items {
		np := &nps.Items[i]
		addNode(TopoNode{ID: topoID("netpol", np.Namespace, np.Name), Kind: "netpol", Name: np.Name, NS: np.Namespace,
			Sub: fmt.Sprintf("ingress %d / egress %d", len(np.Spec.Ingress), len(np.Spec.Egress)), Labels: np.Labels, Selector: np.Spec.PodSelector.MatchLabels})
	}
	for i := range cms.Items {
		c := &cms.Items[i]
		addNode(TopoNode{ID: topoID("configmap", c.Namespace, c.Name), Kind: "configmap", Name: c.Name, NS: c.Namespace,
			Status: fmt.Sprintf("%d keys", len(c.Data)+len(c.BinaryData)), Sub: "ConfigMap", Labels: c.Labels})
	}
	for i := range secs.Items {
		s := &secs.Items[i]
		addNode(TopoNode{ID: topoID("secret", s.Namespace, s.Name), Kind: "secret", Name: s.Name, NS: s.Namespace,
			Status: string(s.Type), Sub: fmt.Sprintf("%d keys", len(s.Data)), Labels: s.Labels})
	}
	for i := range sas.Items {
		sa := &sas.Items[i]
		addNode(TopoNode{ID: topoID("serviceaccount", sa.Namespace, sa.Name), Kind: "serviceaccount", Name: sa.Name, NS: sa.Namespace,
			Sub: "ServiceAccount", Labels: sa.Labels})
	}
	for i := range epsList.Items {
		e := &epsList.Items[i]
		addNode(TopoNode{ID: topoID("endpointslice", e.Namespace, e.Name), Kind: "endpointslice", Name: e.Name, NS: e.Namespace,
			Status: fmt.Sprintf("%d endpoints", len(e.Endpoints)), Sub: e.Labels["kubernetes.io/service-name"], Labels: e.Labels})
	}
	for i := range ics.Items {
		ic := &ics.Items[i]
		addNode(TopoNode{ID: topoID("ingressclass", "", ic.Name), Kind: "ingressclass", Name: ic.Name, Sub: "IngressClass"})
	}

	// ── 3) 边 ────────────────────────────────────────────────────
	// 3.1 ownerReference: Deployment→RS→Pod, StatefulSet/DaemonSet→Pod, CronJob→Job→Pod
	ownerKind := func(k string) string {
		switch k {
		case "Deployment":
			return "deployment"
		case "ReplicaSet":
			return "replicaset"
		case "StatefulSet":
			return "statefulset"
		case "DaemonSet":
			return "daemonset"
		case "Job":
			return "job"
		case "CronJob":
			return "cronjob"
		}
		return ""
	}
	linkOwners := func(kind, ns, name string, refs []metav1.OwnerReference) {
		for _, r := range refs {
			ok := ownerKind(r.Kind)
			if ok == "" {
				continue
			}
			addEdge(TopoEdge{Source: topoID(ok, ns, r.Name), Target: topoID(kind, ns, name), Kind: "owns"})
		}
	}
	// 3.2b Service → EndpointSlice → Pod (kubernetes.io/service-name 标签 + targetRef)
	for i := range epsList.Items {
		e := &epsList.Items[i]
		svcName := e.Labels["kubernetes.io/service-name"]
		if svcName != "" {
			addEdge(TopoEdge{Source: topoID("service", e.Namespace, svcName), Target: topoID("endpointslice", e.Namespace, e.Name), Kind: "endpoint"})
		}
		for _, ep := range e.Endpoints {
			tr := ep.TargetRef
			if tr == nil || tr.Kind != "Pod" || tr.Name == "" {
				continue
			}
			ns := tr.Namespace
			if ns == "" {
				ns = e.Namespace
			}
			addEdge(TopoEdge{Source: topoID("endpointslice", e.Namespace, e.Name), Target: topoID("pod", ns, tr.Name), Kind: "endpoint"})
		}
	}
	for i := range rsList.Items {
		linkOwners("replicaset", rsList.Items[i].Namespace, rsList.Items[i].Name, rsList.Items[i].OwnerReferences)
	}
	for i := range jobs.Items {
		linkOwners("job", jobs.Items[i].Namespace, jobs.Items[i].Name, jobs.Items[i].OwnerReferences)
	}
	for i := range pods.Items {
		linkOwners("pod", pods.Items[i].Namespace, pods.Items[i].Name, pods.Items[i].OwnerReferences)
	}

	// 3.2 Service → Pod (selector 匹配), Service → Endpoints 不够直观, 这里只画上游到 Pod
	for i := range svcs.Items {
		s := &svcs.Items[i]
		if len(s.Spec.Selector) == 0 {
			continue
		}
		sel := labels.SelectorFromSet(s.Spec.Selector)
		lbl := selectorText(s.Spec.Selector)
		for j := range pods.Items {
			p := &pods.Items[j]
			if p.Namespace != s.Namespace || !sel.Matches(labels.Set(p.Labels)) {
				continue
			}
			addEdge(TopoEdge{Source: topoID("service", s.Namespace, s.Name), Target: topoID("pod", p.Namespace, p.Name),
				Label: lbl, Kind: "selector"})
		}
	}

	// 3.3 Ingress → Service (rules.paths + defaultBackend)
	for i := range ings.Items {
		ing := &ings.Items[i]
		addBackend := func(name string) {
			if name == "" {
				return
			}
			addEdge(TopoEdge{Source: topoID("ingress", ing.Namespace, ing.Name), Target: topoID("service", ing.Namespace, name), Kind: "route"})
		}
		if ing.Spec.DefaultBackend != nil && ing.Spec.DefaultBackend.Service != nil {
			addBackend(ing.Spec.DefaultBackend.Service.Name)
		}
		for _, rule := range ing.Spec.Rules {
			if rule.HTTP == nil {
				continue
			}
			for _, p := range rule.HTTP.Paths {
				if p.Backend.Service != nil {
					addBackend(p.Backend.Service.Name)
				}
			}
		}
	}
	// 3.3b Ingress → IngressClass
	for i := range ings.Items {
		ing := &ings.Items[i]
		if cn := ingressClassOf(ing); cn != "" {
			addEdge(TopoEdge{Source: topoID("ingress", ing.Namespace, ing.Name), Target: topoID("ingressclass", "", cn), Kind: "route"})
		}
	}

	// 3.4 Pod → PVC → PV → StorageClass; Pod → Node
	for i := range pods.Items {
		p := &pods.Items[i]
		for _, v := range p.Spec.Volumes {
			if v.PersistentVolumeClaim == nil || v.PersistentVolumeClaim.ClaimName == "" {
				continue
			}
			addEdge(TopoEdge{Source: topoID("pod", p.Namespace, p.Name), Target: topoID("pvc", p.Namespace, v.PersistentVolumeClaim.ClaimName),
				Label: v.Name, Kind: "mount"})
		}
		if p.Spec.NodeName != "" {
			addEdge(TopoEdge{Source: topoID("pod", p.Namespace, p.Name), Target: topoID("node", "", p.Spec.NodeName), Kind: "bind"})
		}
	}
	for i := range pvcs.Items {
		c := &pvcs.Items[i]
		if c.Spec.VolumeName != "" {
			addEdge(TopoEdge{Source: topoID("pvc", c.Namespace, c.Name), Target: topoID("pv", "", c.Spec.VolumeName), Kind: "bind"})
		}
		// PVC 也可以直接指定 StorageClass(无 PV 的延迟绑定场景)
		if c.Spec.StorageClassName != nil && *c.Spec.StorageClassName != "" {
			addEdge(TopoEdge{Source: topoID("pvc", c.Namespace, c.Name), Target: topoID("storageclass", "", *c.Spec.StorageClassName), Kind: "bind"})
		}
	}
	for i := range pvs.Items {
		v := &pvs.Items[i]
		if v.Spec.StorageClassName != "" {
			addEdge(TopoEdge{Source: topoID("pv", "", v.Name), Target: topoID("storageclass", "", v.Spec.StorageClassName), Kind: "bind"})
		}
	}
	// 3.4b StatefulSet volumeClaimTemplates → PVC (<vct>-<sts>-<ordinal>)
	for i := range stsList.Items {
		s := &stsList.Items[i]
		for _, vct := range s.Spec.VolumeClaimTemplates {
			prefix := vct.Name + "-" + s.Name + "-"
			for j := range pvcs.Items {
				c := &pvcs.Items[j]
				if c.Namespace == s.Namespace && strings.HasPrefix(c.Name, prefix) {
					addEdge(TopoEdge{Source: topoID("statefulset", s.Namespace, s.Name), Target: topoID("pvc", c.Namespace, c.Name), Kind: "mount"})
				}
			}
		}
	}
	// 3.4c Pod / 工作负载模板 → ConfigMap / Secret / ServiceAccount
	// (volumes / projected / envFrom / env / imagePullSecrets / serviceAccountName)
	addSpecConfigRefs := func(srcID, srcNS string, ps corev1.PodSpec) {
		addRef := func(kind, name string) {
			if name == "" {
				return
			}
			addEdge(TopoEdge{Source: srcID, Target: topoID(kind, srcNS, name), Kind: "config"})
		}
		for _, v := range ps.Volumes {
			if v.ConfigMap != nil {
				addRef("configmap", v.ConfigMap.Name)
			}
			if v.Secret != nil {
				addRef("secret", v.Secret.SecretName)
			}
			if v.Projected != nil {
				for _, src := range v.Projected.Sources {
					if src.ConfigMap != nil {
						addRef("configmap", src.ConfigMap.Name)
					}
					if src.Secret != nil {
						addRef("secret", src.Secret.Name)
					}
				}
			}
		}
		containers := append([]corev1.Container{}, ps.InitContainers...)
		containers = append(containers, ps.Containers...)
		for _, c := range containers {
			for _, ef := range c.EnvFrom {
				if ef.ConfigMapRef != nil {
					addRef("configmap", ef.ConfigMapRef.Name)
				}
				if ef.SecretRef != nil {
					addRef("secret", ef.SecretRef.Name)
				}
			}
			for _, e := range c.Env {
				if e.ValueFrom == nil {
					continue
				}
				if e.ValueFrom.ConfigMapKeyRef != nil {
					addRef("configmap", e.ValueFrom.ConfigMapKeyRef.Name)
				}
				if e.ValueFrom.SecretKeyRef != nil {
					addRef("secret", e.ValueFrom.SecretKeyRef.Name)
				}
			}
		}
		for _, ips := range ps.ImagePullSecrets {
			addRef("secret", ips.Name)
		}
		if ps.ServiceAccountName != "" {
			addRef("serviceaccount", ps.ServiceAccountName)
		}
	}
	for i := range pods.Items {
		p := &pods.Items[i]
		addSpecConfigRefs(topoID("pod", p.Namespace, p.Name), p.Namespace, p.Spec)
	}
	// 工作负载的 Pod 模板里声明的配置引用(即使当前没有 Pod / 缩容为 0 也保留这条声明关系)
	for i := range deploys.Items {
		d := &deploys.Items[i]
		addSpecConfigRefs(topoID("deployment", d.Namespace, d.Name), d.Namespace, d.Spec.Template.Spec)
	}
	for i := range stsList.Items {
		s := &stsList.Items[i]
		addSpecConfigRefs(topoID("statefulset", s.Namespace, s.Name), s.Namespace, s.Spec.Template.Spec)
	}
	for i := range dsList.Items {
		d := &dsList.Items[i]
		addSpecConfigRefs(topoID("daemonset", d.Namespace, d.Name), d.Namespace, d.Spec.Template.Spec)
	}
	for i := range jobs.Items {
		j := &jobs.Items[i]
		addSpecConfigRefs(topoID("job", j.Namespace, j.Name), j.Namespace, j.Spec.Template.Spec)
	}
	for i := range cronjobs.Items {
		c := &cronjobs.Items[i]
		addSpecConfigRefs(topoID("cronjob", c.Namespace, c.Name), c.Namespace, c.Spec.JobTemplate.Spec.Template.Spec)
	}
	for i := range rsList.Items {
		r := &rsList.Items[i]
		addSpecConfigRefs(topoID("replicaset", r.Namespace, r.Name), r.Namespace, r.Spec.Template.Spec)
	}

	// 3.5 HPA → 目标工作负载
	hpaKind := func(k string) string {
		switch k {
		case "Deployment":
			return "deployment"
		case "StatefulSet":
			return "statefulset"
		case "ReplicaSet":
			return "replicaset"
		}
		return ""
	}
	for i := range hpas.Items {
		h := &hpas.Items[i]
		k := hpaKind(h.Spec.ScaleTargetRef.Kind)
		if k == "" {
			continue
		}
		addEdge(TopoEdge{Source: topoID("hpa", h.Namespace, h.Name), Target: topoID(k, h.Namespace, h.Spec.ScaleTargetRef.Name), Kind: "scale"})
	}

	// 3.6 NetworkPolicy → Pod (podSelector 匹配)
	for i := range nps.Items {
		np := &nps.Items[i]
		sel, err := metav1.LabelSelectorAsSelector(&np.Spec.PodSelector)
		if err != nil {
			continue
		}
		for j := range pods.Items {
			p := &pods.Items[j]
			if p.Namespace != np.Namespace || !sel.Matches(labels.Set(p.Labels)) {
				continue
			}
			addEdge(TopoEdge{Source: topoID("netpol", np.Namespace, np.Name), Target: topoID("pod", p.Namespace, p.Name), Kind: "policy"})
		}
	}

	// ── 4) 裁剪: 未被任何边引用的配置类节点(ConfigMap/Secret/ServiceAccount)不进图 ──
	used := make(map[string]bool, len(edges)*2)
	for _, e := range edges {
		used[e.Source] = true
		used[e.Target] = true
	}
	for id, n := range nodes {
		if (n.Kind == "configmap" || n.Kind == "secret" || n.Kind == "serviceaccount") && !used[id] {
			delete(nodes, id)
		}
	}

	// ── 4) 输出 (排序保证稳定) ───────────────────────────────────
	out := make([]TopoNode, 0, len(nodes))
	for _, n := range nodes {
		out = append(out, *n)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Kind != out[j].Kind {
			return out[i].Kind < out[j].Kind
		}
		if out[i].NS != out[j].NS {
			return out[i].NS < out[j].NS
		}
		return out[i].Name < out[j].Name
	})
	sort.Slice(edges, func(i, j int) bool {
		if edges[i].Source != edges[j].Source {
			return edges[i].Source < edges[j].Source
		}
		return edges[i].Target < edges[j].Target
	})
	return &TopoGraph{Nodes: out, Edges: edges}, nil
}

func selectorText(m map[string]string) string {
	if len(m) == 0 {
		return ""
	}
	parts := make([]string, 0, len(m))
	for k, v := range m {
		parts = append(parts, k+"="+v)
	}
	sort.Strings(parts)
	return strings.Join(parts, ",")
}

// selectorMap 取 LabelSelector 的 matchLabels; 表达式选择器( matchExpressions )不参与。
func selectorMap(sel *metav1.LabelSelector) map[string]string {
	if sel == nil || len(sel.MatchLabels) == 0 {
		return nil
	}
	return sel.MatchLabels
}

func derefInt32(p *int32) int32 {
	if p == nil {
		return 0
	}
	return *p
}

// 保留: 供后续扩展 (Ingress 未设 host 时显示 ingressClassName)
func ingressClassOf(ing *networkingv1.Ingress) string {
	if ing.Spec.IngressClassName != nil {
		return *ing.Spec.IngressClassName
	}
	return ""
}
