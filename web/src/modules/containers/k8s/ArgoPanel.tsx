// Argo CD 应用(只读): 集群里装了 Argo CD (applications.argoproj.io CRD) 才显示.
// 数据来自 /api/plugins/containers/k8s/argo/applications → Application CR 的 spec/status 摘要.

import { useCallback, useEffect, useState } from 'react'
import { getJSON } from '../../../api/client'

interface ArgoApp {
  name: string; namespace: string; project: string
  sync: string; health: string; revision: string
  target: string; path: string; repo: string; dest: string; auto: boolean; age: string
}

interface ArgoRes { ok: boolean; installed?: boolean; apps?: ArgoApp[]; total?: number; error?: string }

const SYNC_CLASS: Record<string, string> = { Synced: 'badge-ok', OutOfSync: 'badge-warn', Unknown: '' }
const HEALTH_CLASS: Record<string, string> = { Healthy: 'badge-ok', Progressing: 'badge-warn', Degraded: 'badge-danger', Missing: 'badge-danger', Suspended: '' }

export default function ArgoPanel({ clusterID }: { clusterID: string }) {
  const [data, setData] = useState<ArgoRes | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(() => {
    if (!clusterID) return
    setLoading(true)
    getJSON<ArgoRes>(`/api/plugins/containers/k8s/argo/applications?cluster=${encodeURIComponent(clusterID)}&_=${Date.now()}`)
      .then((d) => setData(d))
      .catch((e) => setData({ ok: false, error: String(e) }))
      .finally(() => setLoading(false))
  }, [clusterID])
  useEffect(load, [load])

  const apps = data?.apps || []

  return (
    <div className="card k8s-table-card">
      <div className="card-head k8s-card-head">
        <div className="k8s-head-left">
          <span className="k8s-res-title">Argo CD 应用</span>
          <span className="dim k8s-res-hint">读 Application CR（只读）</span>
          <span className="pill pill-sub">{loading ? '加载中…' : `${data?.total ?? apps.length} 个`}</span>
        </div>
        <div className="k8s-head-actions">
          <button className="btn-glass-soft btn-glass-soft-sm" onClick={load}>刷新</button>
        </div>
      </div>

      {data && data.error && <div className="banner banner-err">{data.error}</div>}

      {data && data.installed === false && (
        <div className="banner banner-warn" style={{ lineHeight: 1.7 }}>
          未检测到 Argo CD：本集群里没有 <code className="mono">applications.argoproj.io</code> 这个 CRD。<br />
          在该集群安装 Argo CD（或 Argo CD Operator）后，这里会自动列出 Application 应用（同步状态 / 健康状态 / 目标版本）。
        </div>
      )}

      {data && data.installed !== false && (
        <div className="table-wrap">
          <table className="data-table">
            <thead><tr>
              <th>应用</th><th>命名空间</th><th>项目</th><th>同步</th><th>健康</th>
              <th>目标版本</th><th>已同步提交</th><th>路径</th><th>目标</th><th>自动</th><th>年龄</th>
            </tr></thead>
            <tbody>
              {apps.length === 0 && <tr><td colSpan={11} className="dim">（暂无 Application）</td></tr>}
              {apps.map((a, i) => (
                <tr key={i}>
                  <td className="mono">{a.name}</td>
                  <td className="dim">{a.namespace}</td>
                  <td className="dim">{a.project}</td>
                  <td><span className={`badge ${SYNC_CLASS[a.sync] || ''}`}>{a.sync || '—'}</span></td>
                  <td><span className={`badge ${HEALTH_CLASS[a.health] || ''}`}>{a.health || '—'}</span></td>
                  <td className="mono">{a.target || '—'}</td>
                  <td className="mono dim" title={a.repo}>{a.revision || '—'}</td>
                  <td className="mono dim" title={a.repo}>{a.path || '—'}</td>
                  <td className="mono dim" title={a.repo}>{a.dest || '—'}</td>
                  <td>{a.auto ? '是' : '否'}</td>
                  <td className="dim">{a.age}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
