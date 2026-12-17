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
