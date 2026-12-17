package handlers

// 生态集成(只读) HTTP 层: Argo CD 应用 / Operator(OLM) 概览.
// 都只看集群里有没有对应 CRD; 没有就返回 installed:false, 前端给"未检测到"提示.

import (
	"context"
	"net/http"
	"strings"
	"time"
)

// K8sArgoApplicationsHandler GET ?cluster=&ns= → {installed, apps, total}
func K8sArgoApplicationsHandler(w http.ResponseWriter, r *http.Request) {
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
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	out, err := k8sMgr.ArgoApplications(ctx, cluster, ns)
	if err != nil {
		WriteJSON(w, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	out["ok"] = true
	WriteJSON(w, out)
}

// K8sOperatorOverviewHandler GET ?cluster= → {installed, subscriptions, csvs}
func K8sOperatorOverviewHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !pluginGuard(k8sPluginID, w) {
		return
	}
	cluster := r.URL.Query().Get("cluster")
	if !reK8sClusterID.MatchString(cluster) {
		WriteJSON(w, map[string]any{"ok": false, "error": "invalid cluster"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	out, err := k8sMgr.OperatorOverview(ctx, cluster)
	if err != nil {
		WriteJSON(w, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	out["ok"] = true
	WriteJSON(w, out)
}
