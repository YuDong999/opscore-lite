package handlers

import (
	"context"
	"net/http"
	"strings"
	"time"
)

// K8sTopologyHandler GET ?cluster=&ns= → 资源拓扑图 (nodes + edges)
// ns 为空/缺省=全命名空间; 集群级对象(node / pv / storageclass)始终带上.
func K8sTopologyHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !pluginGuard(k8sPluginID, w) {
		return
	}
	q := r.URL.Query()
	cluster := q.Get("cluster")
	if !reK8sClusterID.MatchString(cluster) {
		WriteJSON(w, map[string]any{"ok": false, "error": "invalid cluster"})
		return
	}
	ns := strings.TrimSpace(q.Get("ns"))
	if ns == "all" {
		ns = ""
	}
	if ns != "" && !reK8sNamespace.MatchString(ns) {
		WriteJSON(w, map[string]any{"ok": false, "error": "invalid namespace"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	g, err := k8sMgr.Topology(ctx, cluster, ns)
	if err != nil {
		WriteJSON(w, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	WriteJSON(w, map[string]any{"ok": true, "nodes": g.Nodes, "edges": g.Edges})
}

// K8sLabelSearchHandler GET ?cluster=&label=key%3Dvalue&ns= → 标签命中的资源清单
func K8sLabelSearchHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !pluginGuard(k8sPluginID, w) {
		return
	}
	q := r.URL.Query()
	cluster := q.Get("cluster")
	if !reK8sClusterID.MatchString(cluster) {
		WriteJSON(w, map[string]any{"ok": false, "error": "invalid cluster"})
		return
	}
	ns := strings.TrimSpace(q.Get("ns"))
	if ns == "all" {
		ns = ""
	}
	if ns != "" && !reK8sNamespace.MatchString(ns) {
		WriteJSON(w, map[string]any{"ok": false, "error": "invalid namespace"})
		return
	}
	label := strings.TrimSpace(q.Get("label"))
	key, value, ok := strings.Cut(label, "=")
	key = strings.TrimSpace(key)
	if !ok || key == "" {
		WriteJSON(w, map[string]any{"ok": false, "error": "label 需为 key=value"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	hits, err := k8sMgr.SearchByLabel(ctx, cluster, ns, key, value)
	if err != nil {
		WriteJSON(w, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	WriteJSON(w, map[string]any{"ok": true, "hits": hits})
}
