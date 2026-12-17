package kubernetes

// 生态集成(只读): Argo CD 应用 / Operator(OLM) 概览.
// 两者都是"集群里装了才有"的 CRD: 先看 CRD 是否已发现, 没装就返回 installed:false 让前端提示.

import (
	"context"
	"fmt"
	"strings"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// hasCRD 判断集群里是否已发现某个 CRD (<plural>.<group>).
func (m *Manager) hasCRD(ctx context.Context, clusterID, shortName string) bool {
	if _, ok := m.LookupCRD(clusterID, shortName); ok {
		return true
	}
	if _, err := m.DiscoverCRDs(ctx, clusterID, true); err == nil {
		if _, ok := m.LookupCRD(clusterID, shortName); ok {
			return true
		}
	}
	return false
}

func nestedStr(obj map[string]any, path ...string) string {
	v, _, _ := unstructured.NestedString(obj, path...)
	return v
}

// ArgoApplications 列 Argo CD 的 Application 对象 (argoproj.io/v1alpha1).
// 返回 {installed, total, apps:[{name,namespace,project,sync,health,revision,target,path,repo,dest,auto,age}]}.
func (m *Manager) ArgoApplications(ctx context.Context, clusterID, ns string) (map[string]any, error) {
	if !m.hasCRD(ctx, clusterID, "applications.argoproj.io") {
		return map[string]any{"installed": false, "apps": []map[string]any{}, "total": 0}, nil
	}
	dc, err := m.DynamicClient(clusterID)
	if err != nil {
		return nil, err
	}
	gvr := schema.GroupVersionResource{Group: "argoproj.io", Version: "v1alpha1", Resource: "applications"}
	list, err := dc.Resource(gvr).Namespace(ns).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, fmt.Errorf("list applications: %w", err)
	}
	now := time.Now()
	apps := make([]map[string]any, 0, len(list.Items))
	for i := range list.Items {
		it := &list.Items[i]
		obj := it.Object
		syncSt := nestedStr(obj, "status", "sync", "status")
		health := nestedStr(obj, "status", "health", "status")
		rev := nestedStr(obj, "status", "sync", "revision")
		if len(rev) > 8 {
			rev = rev[:8]
		}
		dest := nestedStr(obj, "spec", "destination", "name")
		if dest == "" {
			dest = nestedStr(obj, "spec", "destination", "server")
		}
		dns := nestedStr(obj, "spec", "destination", "namespace")
		if dns != "" {
			dest = dest + "/" + dns
		}
		_, auto, _ := unstructured.NestedMap(obj, "spec", "syncPolicy", "automated")
		apps = append(apps, map[string]any{
			"name": it.GetName(), "namespace": it.GetNamespace(),
			"project": nestedStr(obj, "spec", "project"),
			"sync":    syncSt, "health": health, "revision": rev,
			"target": nestedStr(obj, "spec", "source", "targetRevision"),
			"path":   nestedStr(obj, "spec", "source", "path"),
			"repo":   nestedStr(obj, "spec", "source", "repoURL"),
			"dest":   dest,
			"auto":   auto,
			"age":    humanAge(it.GetCreationTimestamp().Time, now),
		})
	}
	return map[string]any{"installed": true, "apps": apps, "total": len(apps)}, nil
}

// OperatorOverview 列 OLM (Operator Lifecycle Manager) 的 Subscription / ClusterServiceVersion.
func (m *Manager) OperatorOverview(ctx context.Context, clusterID string) (map[string]any, error) {
	if !m.hasCRD(ctx, clusterID, "subscriptions.operators.coreos.com") {
		return map[string]any{"installed": false, "subscriptions": []map[string]any{}, "csvs": []map[string]any{}}, nil
	}
	dc, err := m.DynamicClient(clusterID)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	subs := make([]map[string]any, 0)
	if list, err := dc.Resource(schema.GroupVersionResource{Group: "operators.coreos.com", Version: "v1alpha1", Resource: "subscriptions"}).
		Namespace("").List(ctx, metav1.ListOptions{}); err == nil {
		for i := range list.Items {
			it := &list.Items[i]
			obj := it.Object
			subs = append(subs, map[string]any{
				"name": it.GetName(), "namespace": it.GetNamespace(),
				"package":      nestedStr(obj, "spec", "name"),
				"channel":      nestedStr(obj, "spec", "channel"),
				"source":       nestedStr(obj, "spec", "source"),
				"installedCSV": nestedStr(obj, "status", "installedCSV"),
				"state":        nestedStr(obj, "status", "state"),
				"age":          humanAge(it.GetCreationTimestamp().Time, now),
			})
		}
	}
	csvs := make([]map[string]any, 0)
	if list, err := dc.Resource(schema.GroupVersionResource{Group: "operators.coreos.com", Version: "v1alpha1", Resource: "clusterserviceversions"}).
		Namespace("").List(ctx, metav1.ListOptions{}); err == nil {
		for i := range list.Items {
			it := &list.Items[i]
			obj := it.Object
			csvs = append(csvs, map[string]any{
				"name": it.GetName(), "namespace": it.GetNamespace(),
				"displayName": nestedStr(obj, "spec", "displayName"),
				"version":     nestedStr(obj, "spec", "version"),
				"phase":       nestedStr(obj, "status", "phase"),
				"age":         humanAge(it.GetCreationTimestamp().Time, now),
			})
		}
	}
	return map[string]any{"installed": true, "subscriptions": subs, "csvs": csvs}, nil
}

// 避免未使用告警/未来扩展占位
var _ = strings.TrimSpace
