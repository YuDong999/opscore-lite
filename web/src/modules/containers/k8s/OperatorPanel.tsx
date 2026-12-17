// Operator (OLM) 概览(只读): 集群里装了 OLM (subscriptions.operators.coreos.com CRD) 才显示.
// 数据来自 /api/plugins/containers/k8s/operator/overview → Subscription + ClusterServiceVersion 摘要.

import { useCallback, useEffect, useState } from 'react'
import { getJSON } from '../../../api/client'

interface Sub {
  name: string; namespace: string; package: string; channel: string; source: string
  installedCSV: string; state: string; age: string
}
interface Csv {
  name: string; namespace: string; displayName: string; version: string; phase: string; age: string
}
interface OpRes { ok: boolean; installed?: boolean; subscriptions?: Sub[]; csvs?: Csv[]; error?: string }

const PHASE_CLASS: Record<string, string> = { Succeeded: 'badge-ok', Installing: 'badge-warn', Failed: 'badge-danger', Pending: 'badge-warn' }

export default function OperatorPanel({ clusterID }: { clusterID: string }) {
  const [data, setData] = useState<OpRes | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(() => {
    if (!clusterID) return
    setLoading(true)
    getJSON<OpRes>(`/api/plugins/containers/k8s/operator/overview?cluster=${encodeURIComponent(clusterID)}&_=${Date.now()}`)
      .then((d) => setData(d))
      .catch((e) => setData({ ok: false, error: String(e) }))
      .finally(() => setLoading(false))
  }, [clusterID])
  useEffect(load, [load])

  const subs = data?.subscriptions || []
  const csvs = data?.csvs || []

  return (
    <div className="card k8s-table-card" style={{ overflow: 'auto' }}>
      <div className="card-head k8s-card-head">
        <div className="k8s-head-left">
          <span className="k8s-res-title">Operator (OLM)</span>
          <span className="dim k8s-res-hint">Subscription / ClusterServiceVersion（只读）</span>
          <span className="pill pill-sub">{loading ? '加载中…' : `订阅 ${subs.length} · CSV ${csvs.length}`}</span>
        </div>
        <div className="k8s-head-actions">
          <button className="btn-glass-soft btn-glass-soft-sm" onClick={load}>刷新</button>
        </div>
      </div>

      {data && data.error && <div className="banner banner-err">{data.error}</div>}

      {data && data.installed === false && (
        <div className="banner banner-warn" style={{ lineHeight: 1.7 }}>
          未检测到 Operator Lifecycle Manager (OLM)：本集群里没有 <code className="mono">subscriptions.operators.coreos.com</code> 这个 CRD。<br />
          装 OLM（OperatorHub 的标准做法）后这里会自动列出已安装 Operator 的订阅与 CSV 状态。
        </div>
      )}

      {data && data.installed !== false && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', minHeight: 0 }}>
          <div>
            <div className="dim" style={{ fontSize: '0.75rem', margin: '0.25rem 0' }}>Subscriptions</div>
            <div className="table-wrap">
              <table className="data-table">
                <thead><tr><th>名称</th><th>命名空间</th><th>Package</th><th>Channel</th><th>Source</th><th>已装 CSV</th><th>状态</th><th>年龄</th></tr></thead>
                <tbody>
                  {subs.length === 0 && <tr><td colSpan={8} className="dim">（暂无 Subscription）</td></tr>}
                  {subs.map((s, i) => (
                    <tr key={i}>
                      <td className="mono">{s.name}</td><td className="dim">{s.namespace}</td>
                      <td className="mono">{s.package}</td><td className="dim">{s.channel || '—'}</td>
                      <td className="dim">{s.source || '—'}</td><td className="mono dim">{s.installedCSV || '—'}</td>
                      <td>{s.state || '—'}</td><td className="dim">{s.age}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          <div>
            <div className="dim" style={{ fontSize: '0.75rem', margin: '0.25rem 0' }}>ClusterServiceVersions</div>
            <div className="table-wrap">
              <table className="data-table">
                <thead><tr><th>名称</th><th>命名空间</th><th>显示名</th><th>版本</th><th>Phase</th><th>年龄</th></tr></thead>
                <tbody>
                  {csvs.length === 0 && <tr><td colSpan={6} className="dim">（暂无 CSV）</td></tr>}
                  {csvs.map((c, i) => (
                    <tr key={i}>
                      <td className="mono">{c.name}</td><td className="dim">{c.namespace}</td>
                      <td>{c.displayName || '—'}</td><td className="mono">{c.version || '—'}</td>
                      <td><span className={`badge ${PHASE_CLASS[c.phase] || ''}`}>{c.phase || '—'}</span></td>
                      <td className="dim">{c.age}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
