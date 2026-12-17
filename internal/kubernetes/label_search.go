package kubernetes

import (
	"context"
	"fmt"
	"sort"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
)

// LabelHit 是按标签检索命中的一条资源。
type LabelHit struct {
	Kind      string `json:"kind"` // 展示用 Kind: Deployment / Pod ...
	Res       string `json:"res"`  // API 资源名: deployments / pods ...
	Namespace string `json:"namespace,omitempty"`
	Name      string `json:"name"`
}

// labelSearchTypes 标签检索覆盖的常见资源(按展示顺序)。
var labelSearchTypes = []struct{ res, kind string }{
	{"pods", "Pod"},
	{"deployments", "Deployment"},
	{"statefulsets", "StatefulSet"},
	{"daemonsets", "DaemonSet"},
	{"replicasets", "ReplicaSet"},
	{"jobs", "Job"},
	{"cronjobs", "CronJob"},
	{"services", "Service"},
	{"ingresses", "Ingress"},
	{"configmaps", "ConfigMap"},
	{"secrets", "Secret"},
	{"persistentvolumeclaims", "PersistentVolumeClaim"},
	{"serviceaccounts", "ServiceAccount"},
	{"horizontalpodautoscalers", "HorizontalPodAutoscaler"},
	{"networkpolicies", "NetworkPolicy"},
}

// SearchByLabel 返回集群中带指定标签(键 + 值)的常见资源。ns 为空表示全部命名空间。
func (m *Manager) SearchByLabel(ctx context.Context, clusterID, ns, key, value string) ([]LabelHit, error) {
	if key == "" {
		return nil, fmt.Errorf("label key is empty")
	}
	dyn, err := m.DynamicClient(clusterID)
	if err != nil {
		return nil, err
	}
	selector := labels.SelectorFromSet(labels.Set{key: value}).String()
	out := make([]LabelHit, 0, 16)
	for _, t := range labelSearchTypes {
		gvr, effectiveNs, err := m.resolveGVRAndNs(clusterID, t.res, ns)
		if err != nil {
			continue
		}
		list, err := dyn.Resource(gvr).Namespace(effectiveNs).List(ctx, metav1.ListOptions{LabelSelector: selector})
		if err != nil {
			continue // 某些资源类型可能在不同集群版本里不可用，跳过即可
		}
		for i := range list.Items {
			it := list.Items[i]
			out = append(out, LabelHit{Kind: t.kind, Res: t.res, Namespace: it.GetNamespace(), Name: it.GetName()})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Kind != out[j].Kind {
			return out[i].Kind < out[j].Kind
		}
		if out[i].Namespace != out[j].Namespace {
			return out[i].Namespace < out[j].Namespace
		}
		return out[i].Name < out[j].Name
	})
	return out, nil
}
