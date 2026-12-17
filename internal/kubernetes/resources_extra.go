package kubernetes

// 第二批内置资源(此前只列了 30 种常用资源, 这一批是 kubectl api-resources 里其余常见项):
// endpoints / endpointslices / leases / certificatesigningrequests / runtimeclasses /
// csidrivers / csinodes / csistoragecapacities / volumeattachments /
// mutatingwebhookconfigurations / validatingwebhookconfigurations / apiservices /
// flowschemas / prioritylevelconfigurations / controllerrevisions / podtemplates / replicationcontrollers
//
// 行提取全部走 unstructured (动态客户端返回的对象), 不依赖具体 typed 结构。

import (
	"fmt"
	"strings"
	"time"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// extraRowFns: res → 行提取函数。由 resource.go rowOf 优先查这张表。
var extraRowFns = map[string]func(obj map[string]any, name, ns, age string) map[string]any{
	"endpoints":                       rowEndpoints,
	"endpointslices":                  rowEndpointSlices,
	"leases":                          rowLease,
	"certificatesigningrequests":      rowCSR,
	"runtimeclasses":                  rowRuntimeClass,
	"csidrivers":                      rowCSIDriver,
	"csinodes":                        rowCSINode,
	"csistoragecapacities":            rowCSIStorageCapacity,
	"volumeattachments":               rowVolumeAttachment,
	"mutatingwebhookconfigurations":   rowWebhookConfig,
	"validatingwebhookconfigurations": rowWebhookConfig,
	"apiservices":                     rowAPIService,
	"flowschemas":                     rowFlowSchema,
	"prioritylevelconfigurations":     rowPriorityLevelConfig,
	"controllerrevisions":             rowControllerRevision,
	"podtemplates":                    rowPodTemplate,
	"replicationcontrollers":          rowReplicationController,
}

func anyInt(v any) int64 {
	switch x := v.(type) {
	case int64:
		return x
	case int32:
		return int64(x)
	case int:
		return int64(x)
	case float64:
		return int64(x)
	case uint64:
		return int64(x)
	}
	return 0
}

func rowEndpoints(obj map[string]any, name, ns, age string) map[string]any {
	addrs := make([]string, 0, 8)
	total := 0
	subs, _, _ := unstructured.NestedSlice(obj, "subsets")
	for _, s := range subs {
		sm, ok := s.(map[string]any)
		if !ok {
			continue
		}
		ips, _ := sm["addresses"].([]any)
		ports, _ := sm["ports"].([]any)
		for _, a := range ips {
			am, _ := a.(map[string]any)
			ip, _ := am["ip"].(string)
			if ip == "" {
				continue
			}
			total++
			if len(addrs) < 4 && len(ports) > 0 {
				pm, _ := ports[0].(map[string]any)
				addrs = append(addrs, fmt.Sprintf("%s:%d", ip, anyInt(pm["port"])))
			}
		}
	}
	if total > 4 {
		addrs = append(addrs, fmt.Sprintf("… (+%d)", total-4))
	}
	return map[string]any{"name": name, "namespace": ns, "addresses": strings.Join(addrs, ", "), "count": total, "age": age}
}

func rowEndpointSlices(obj map[string]any, name, ns, age string) map[string]any {
	addrs := make([]string, 0, 6)
	eps, _, _ := unstructured.NestedSlice(obj, "endpoints")
	for _, e := range eps {
		em, ok := e.(map[string]any)
		if !ok {
			continue
		}
		aa, _ := em["addresses"].([]any)
		for _, a := range aa {
			if s, ok := a.(string); ok && s != "" {
				addrs = append(addrs, s)
			}
		}
	}
	ports := make([]string, 0, 2)
	ps, _, _ := unstructured.NestedSlice(obj, "ports")
	for _, p := range ps {
		pm, _ := p.(map[string]any)
		if pn := anyInt(pm["port"]); pn > 0 {
			ports = append(ports, fmt.Sprintf("%d", pn))
		}
	}
	if len(addrs) > 4 {
		addrs = append(addrs[:4], fmt.Sprintf("… (+%d)", len(addrs)-4))
	}
	return map[string]any{"name": name, "namespace": ns, "addresses": strings.Join(addrs, ", "),
		"ports": strings.Join(ports, ","), "endpoints": len(eps), "age": age}
}

func rowLease(obj map[string]any, name, ns, age string) map[string]any {
	holder, _, _ := unstructured.NestedString(obj, "spec", "holderIdentity")
	renew, _, _ := unstructured.NestedString(obj, "spec", "renewTime")
	renewTxt := ""
	if renew != "" {
		if t, err := time.Parse(time.RFC3339Nano, renew); err == nil {
			renewTxt = humanAge(t, time.Now())
		} else {
			renewTxt = renew
		}
	}
	dur := anyInt(func() any { v, _, _ := unstructured.NestedFieldNoCopy(obj, "spec", "leaseDurationSeconds"); return v }())
	return map[string]any{"name": name, "namespace": ns, "holder": holder, "renew": renewTxt, "duration": dur, "age": age}
}

func rowCSR(obj map[string]any, name, ns, age string) map[string]any {
	signer, _, _ := unstructured.NestedString(obj, "spec", "signerName")
	requester, _, _ := unstructured.NestedString(obj, "spec", "username")
	state := "Pending"
	if conds, ok, _ := unstructured.NestedSlice(obj, "status", "conditions"); ok {
		for _, c := range conds {
			cm, ok := c.(map[string]any)
			if !ok {
				continue
			}
			t, _ := cm["type"].(string)
			switch t {
			case "Approved", "Denied", "Failed":
				state = t
			}
		}
	}
	return map[string]any{"name": name, "signer": signer, "requester": requester, "state": state, "age": age}
}

func rowRuntimeClass(obj map[string]any, name, ns, age string) map[string]any {
	handler, _, _ := unstructured.NestedString(obj, "handler")
	if handler == "" {
		handler, _, _ = unstructured.NestedString(obj, "spec", "handler")
	}
	return map[string]any{"name": name, "handler": handler, "age": age}
}

func rowCSIDriver(obj map[string]any, name, ns, age string) map[string]any {
	attach, _, _ := unstructured.NestedBool(obj, "spec", "attachRequired")
	podInfo, _, _ := unstructured.NestedBool(obj, "spec", "podInfoOnMount")
	return map[string]any{"name": name, "attach": attach, "podInfo": podInfo, "age": age}
}

func rowCSINode(obj map[string]any, name, ns, age string) map[string]any {
	drivers, _, _ := unstructured.NestedSlice(obj, "spec", "drivers")
	names := make([]string, 0, len(drivers))
	for _, d := range drivers {
		dm, ok := d.(map[string]any)
		if !ok {
			continue
		}
		if n, _ := dm["name"].(string); n != "" {
			names = append(names, n)
		}
	}
	return map[string]any{"name": name, "drivers": len(drivers), "driverNames": strings.Join(names, ", "), "age": age}
}

func rowCSIStorageCapacity(obj map[string]any, name, ns, age string) map[string]any {
	sc, _, _ := unstructured.NestedString(obj, "storageClassName")
	capv, _, _ := unstructured.NestedFieldNoCopy(obj, "capacity")
	capTxt := "-"
	if capv != nil {
		capTxt = fmt.Sprintf("%v", capv)
	}
	return map[string]any{"name": name, "namespace": ns, "storageClass": sc, "capacity": capTxt, "age": age}
}

func rowVolumeAttachment(obj map[string]any, name, ns, age string) map[string]any {
	node, _, _ := unstructured.NestedString(obj, "spec", "nodeName")
	vol, _, _ := unstructured.NestedString(obj, "spec", "source", "persistentVolumeName")
	attached, _, _ := unstructured.NestedBool(obj, "status", "attached")
	return map[string]any{"name": name, "node": node, "volume": vol, "attached": attached, "age": age}
}

func rowWebhookConfig(obj map[string]any, name, ns, age string) map[string]any {
	wh, _, _ := unstructured.NestedSlice(obj, "webhooks")
	return map[string]any{"name": name, "webhooks": len(wh), "age": age}
}

func rowAPIService(obj map[string]any, name, ns, age string) map[string]any {
	group, _, _ := unstructured.NestedString(obj, "spec", "group")
	version, _, _ := unstructured.NestedString(obj, "spec", "version")
	avail := "Unknown"
	if conds, ok, _ := unstructured.NestedSlice(obj, "status", "conditions"); ok {
		for _, c := range conds {
			cm, ok := c.(map[string]any)
			if !ok {
				continue
			}
			if t, _ := cm["type"].(string); t == "Available" {
				avail, _ = cm["status"].(string)
			}
		}
	}
	gv := version
	if group != "" {
		gv = group + "/" + version
	}
	return map[string]any{"name": name, "groupVersion": gv, "available": avail, "age": age}
}

func rowFlowSchema(obj map[string]any, name, ns, age string) map[string]any {
	prec := anyInt(func() any { v, _, _ := unstructured.NestedFieldNoCopy(obj, "spec", "matchingPrecedence"); return v }())
	return map[string]any{"name": name, "precedence": prec, "age": age}
}

func rowPriorityLevelConfig(obj map[string]any, name, ns, age string) map[string]any {
	typ, _, _ := unstructured.NestedString(obj, "spec", "type")
	shares := anyInt(func() any {
		v, _, _ := unstructured.NestedFieldNoCopy(obj, "spec", "limited", "nominalConcurrencyShares")
		return v
	}())
	return map[string]any{"name": name, "type": typ, "shares": shares, "age": age}
}

func rowControllerRevision(obj map[string]any, name, ns, age string) map[string]any {
	rev := anyInt(func() any { v, _, _ := unstructured.NestedFieldNoCopy(obj, "revision"); return v }())
	return map[string]any{"name": name, "namespace": ns, "revision": rev, "age": age}
}

func rowPodTemplate(obj map[string]any, name, ns, age string) map[string]any {
	cnt := 0
	if tpl, ok, _ := unstructured.NestedMap(obj, "template"); ok {
		if tspec, ok := tpl["spec"].(map[string]any); ok {
			if cs, ok := tspec["containers"].([]any); ok {
				cnt = len(cs)
			}
		}
	}
	return map[string]any{"name": name, "namespace": ns, "containers": cnt, "age": age}
}

func rowReplicationController(obj map[string]any, name, ns, age string) map[string]any {
	want := anyInt(func() any { v, _, _ := unstructured.NestedFieldNoCopy(obj, "spec", "replicas"); return v }())
	got := anyInt(func() any { v, _, _ := unstructured.NestedFieldNoCopy(obj, "status", "replicas"); return v }())
	return map[string]any{"name": name, "namespace": ns, "replicas": fmt.Sprintf("%d/%d", got, want), "age": age}
}
