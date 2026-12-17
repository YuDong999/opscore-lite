// 资源拓扑图: 把 K8s 对象之间"谁连谁"画成**固定分层的结构图**
//   入口(Ingress) → 服务(Service) → 工作负载(Deployment/STS/DS/Job/CronJob) → Pod → 存储(PVC→PV→SC) / 节点(Node)
//   策略(HPA / NetworkPolicy) 单独放最后一列
// 每列只放一类对象、列头写层名；默认折叠掉 ReplicaSet（工作负载直接连 Pod），需要时勾选再看。
// 节点 = 每个 K8s 对象一条；边 = 一跳直接关系（ownerReference / label selector / 字段引用）。
// 画布仍用 ReactFlow（同 dbmanager ER 图同一套依赖），拖放位置存 localStorage，可导出 SVG/PNG。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import ReactFlow, {
  Background, Controls, MiniMap, useNodesState, useEdgesState, useReactFlow, ReactFlowProvider,
  Handle, Position, MarkerType, type Node, type Edge,
} from 'reactflow'
import 'reactflow/dist/style.css'
import { toPng, toSvg } from 'html-to-image'
import { getJSON } from '../../../api/client'

interface TopoNodeRaw { id: string; kind: string; name: string; namespace?: string; status?: string; sub?: string }
interface TopoEdgeRaw { source: string; target: string; label?: string; kind?: string }

const KIND_META: Record<string, { label: string; color: string }> = {
  ingress: { label: 'Ingress', color: '#f59e0b' },
  service: { label: 'Service', color: '#22c55e' },
  deployment: { label: 'Deployment', color: '#6366f1' },
  replicaset: { label: 'ReplicaSet', color: '#818cf8' },
  statefulset: { label: 'StatefulSet', color: '#6366f1' },
  daemonset: { label: 'DaemonSet', color: '#6366f1' },
  job: { label: 'Job', color: '#6366f1' },
  cronjob: { label: 'CronJob', color: '#6366f1' },
  pod: { label: 'Pod', color: '#06b6d4' },
  pvc: { label: 'PVC', color: '#a855f7' },
  pv: { label: 'PV', color: '#a855f7' },
  storageclass: { label: 'StorageClass', color: '#a855f7' },
  node: { label: 'Node', color: '#64748b' },
  hpa: { label: 'HPA', color: '#f97316' },
  netpol: { label: 'NetworkPolicy', color: '#ef4444' },
}

// 固定层序（列）。同一层里可放多个 kind（如 工作负载 列含 Deployment/STS/DS/Job/CronJob）。
const LAYER_OF: Record<string, number> = {
  ingress: 0, service: 1,
  deployment: 2, statefulset: 2, daemonset: 2, job: 2, cronjob: 2, replicaset: 2,
  pod: 3, pvc: 4, pv: 5, storageclass: 6, node: 7, hpa: 8, netpol: 8,
}
const LANE_TITLE: Record<number, string> = {
  0: '入口', 1: '服务', 2: '工作负载', 3: 'Pod', 4: 'PVC', 5: 'PV', 6: 'StorageClass', 7: '节点', 8: '策略',
}
// 边语义配色：归属=accent / 选择器=绿 / 路由=橙 / 挂载=紫 / 绑定=灰虚线 / 扩缩=橙虚线 / 策略=红虚线
const EDGE_STYLE: Record<string, { color: string; dash?: string }> = {
  owns: { color: 'var(--accent)' },
  selector: { color: '#22c55e' },
  route: { color: '#f59e0b' },
  mount: { color: '#a855f7' },
  bind: { color: '#94a3b8', dash: '5 4' },
  scale: { color: '#f97316', dash: '4 3' },
  policy: { color: '#ef4444', dash: '3 3' },
}

const NODE_W = 200
const NODE_H = 54
const V_GAP = 14
const COL_STEP = NODE_W + 90   // 列宽 + 列间距
const LANE_HEAD_GAP = 34

const posKey = (clusterID: string, ns: string) => `k8s-topo-pos2:${clusterID}:${ns}`

// ReplicaSet 折叠：Deployment→ReplicaSet→Pod 合成 Deployment→Pod，并去掉 ReplicaSet 节点
function collapseReplicaSets(nodes: TopoNodeRaw[], edges: TopoEdgeRaw[]): { nodes: TopoNodeRaw[]; edges: TopoEdgeRaw[] } {
  const rs = new Set(nodes.filter((n) => n.kind === 'replicaset').map((n) => n.id))
  if (rs.size === 0) return { nodes, edges }
  const rsOwner = new Map<string, string>()
  for (const e of edges) {
    if (e.kind === 'owns' && rs.has(e.target) && !rs.has(e.source)) rsOwner.set(e.target, e.source)
  }
  const outE: TopoEdgeRaw[] = []
  for (const e of edges) {
    if (rs.has(e.source) || rs.has(e.target)) continue
    outE.push(e)
  }
  for (const e of edges) {
    if (e.kind === 'owns' && rs.has(e.source) && !rs.has(e.target)) {
      const owner = rsOwner.get(e.source)
      if (owner) outE.push({ source: owner, target: e.target, kind: 'owns' })
    }
  }
  return { nodes: nodes.filter((n) => !rs.has(n.id)), edges: outE }
}

// 固定分层布局：列 = 层序（只保留有内容的层），列内按 工作负载顺序 排序（Pod 紧跟其工作负载）
function buildLayeredLayout(view: { nodes: TopoNodeRaw[]; edges: TopoEdgeRaw[] }) {
  const byLayer = new Map<number, TopoNodeRaw[]>()
  for (const n of view.nodes) {
    const l = LAYER_OF[n.kind] ?? 99
    if (!byLayer.has(l)) byLayer.set(l, [])
    byLayer.get(l)!.push(n)
  }
  const layers = Array.from(byLayer.keys()).sort((a, b) => a - b)

  // 工作负载列的排序（Pod 按它的 owner 序号排，同 owner 的 Pod 挨在一起）
  const wls = (byLayer.get(2) || []).slice().sort((a, b) =>
    (a.namespace || '').localeCompare(b.namespace || '') || a.name.localeCompare(b.name))
  const wlIdx = new Map<string, number>()
  wls.forEach((w, i) => wlIdx.set(w.id, i))
  const ownerOf = new Map<string, string>()
  for (const e of view.edges) if (e.kind === 'owns') ownerOf.set(e.target, e.source)

  const pos = new Map<string, { x: number; y: number }>()
  const heights: number[] = []
  layers.forEach((l) => {
    const col = byLayer.get(l)!
    if (l === 3) {
      col.sort((a, b) => {
        const ia = wlIdx.get(ownerOf.get(a.id) || '') ?? 1e6
        const ib = wlIdx.get(ownerOf.get(b.id) || '') ?? 1e6
        if (ia !== ib) return ia - ib
        return a.name.localeCompare(b.name)
      })
    } else {
      col.sort((a, b) => (a.namespace || '').localeCompare(b.namespace || '') || a.name.localeCompare(b.name))
    }
    const total = col.length * NODE_H + Math.max(0, col.length - 1) * V_GAP
    heights.push(total)
    col.forEach((n, i) => {
      pos.set(n.id, { x: 0, y: i * (NODE_H + V_GAP) - total / 2 })
    })
  })
  const maxH = Math.max(0, ...heights)
  layers.forEach((l, ci) => {
    for (const n of byLayer.get(l)!) {
      const p = pos.get(n.id)!
      p.x = ci * COL_STEP
    }
  })
  const headers: Node[] = layers.map((l, ci) => ({
    id: 'lane:' + l,
    type: 'laneHead',
    position: { x: ci * COL_STEP, y: -maxH / 2 - LANE_HEAD_GAP - 16 },
    data: { title: LANE_TITLE[l] || '', count: byLayer.get(l)!.length },
    draggable: false,
    selectable: false,
  }))
  return { pos, headers }
}

function K8sTopoNode({ data }: { data: any }) {
  const meta = KIND_META[data.kind] || { label: data.kind, color: 'var(--accent)' }
  return (
    <div style={{
      background: 'var(--surface-solid)', border: '1px solid var(--border)', borderLeft: `4px solid ${meta.color}`,
      borderRadius: 6, width: NODE_W, fontSize: 11.5, overflow: 'hidden',
      boxShadow: '0 1px 3px rgba(0,0,0,0.12)', cursor: 'pointer',
    }}>
      <div style={{ padding: '2px 6px 0', display: 'flex', alignItems: 'center', gap: 5 }}>
        <span style={{ fontSize: 9.5, fontWeight: 700, color: meta.color, letterSpacing: '.02em' }}>{meta.label}</span>
        <span style={{ marginLeft: 'auto', fontSize: 10, color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>{data.status}</span>
      </div>
      <div style={{ padding: '1px 6px 0', fontWeight: 650, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
        title={data.name}>{data.name}</div>
      <div style={{ padding: '0 6px 3px', fontSize: 10, color: 'var(--text-dim)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
        title={data.sub}>{data.sub || ' '}</div>
      <Handles />
    </div>
  )
}

function LaneHead({ data }: { data: { title: string; count: number } }) {
  return (
    <div style={{ width: NODE_W, textAlign: 'center', pointerEvents: 'none' }}>
      <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', letterSpacing: '.04em' }}>{data.title}</span>
      <span style={{ fontSize: 10, color: 'var(--text-dim)', marginLeft: 4 }}>{data.count}</span>
    </div>
  )
}

function Handles() {
  const s = { width: 6, height: 6, background: 'var(--accent)' }
  return (
    <>
      <Handle type="source" position={Position.Right} style={{ ...s, right: -3 }} />
      <Handle type="target" position={Position.Left} style={{ ...s, left: -3 }} />
      <Handle type="source" position={Position.Bottom} style={{ ...s, bottom: -3 }} />
      <Handle type="target" position={Position.Top} style={{ ...s, top: -3 }} />
    </>
  )
}

interface Props { clusterID: string; namespaces: string[] }

const NODE_TYPES = { k8sTopo: K8sTopoNode, laneHead: LaneHead }

function edgeVisual(kind?: string) {
  const st = EDGE_STYLE[kind || ''] || { color: 'var(--accent)' }
  return {
    style: {
      stroke: st.color,
      strokeWidth: 1.4,
      opacity: 0.75,
      ...(st.dash ? { strokeDasharray: st.dash } : {}),
    } as any,
    markerEnd: { type: MarkerType.ArrowClosed, width: 9, height: 9, color: st.color } as any,
  }
}

function TopoInner({ clusterID, namespaces }: Props) {
  const [ns, setNs] = useState('all')
  const [showRS, setShowRS] = useState(false)
  const [graph, setGraph] = useState<{ nodes: TopoNodeRaw[]; edges: TopoEdgeRaw[] } | null>(null)
  const [err, setErr] = useState('')
  const [loading, setLoading] = useState(true)
  const [focusId, setFocusId] = useState('')
  const [nodes, setNodes, onNodesChange] = useNodesState([])
  const [edges, setEdges, onEdgesChange] = useEdgesState([])
  const { fitView } = useReactFlow()
  const wrapRef = useRef<HTMLDivElement>(null)

  const load = useCallback(() => {
    if (!clusterID) return
    setLoading(true); setErr('')
    const nsQ = ns === 'all' ? '' : `&ns=${encodeURIComponent(ns)}`
    getJSON<{ ok: boolean; nodes?: TopoNodeRaw[]; edges?: TopoEdgeRaw[]; error?: string }>(
      `/api/plugins/containers/k8s/topology?cluster=${encodeURIComponent(clusterID)}${nsQ}&_=${Date.now()}`,
    )
      .then((d) => {
        if (!d.ok) { setErr(d.error || '加载拓扑失败'); setGraph(null); return }
        setGraph({ nodes: d.nodes || [], edges: d.edges || [] })
      })
      .catch((e) => { setErr(String(e && e.message ? e.message : e)); setGraph(null) })
      .finally(() => setLoading(false))
  }, [clusterID, ns])
  useEffect(load, [load])
  useEffect(() => { setFocusId('') }, [clusterID, ns])

  // 视图图：默认折叠 ReplicaSet（工作负载直接连 Pod）
  const view = useMemo(() => {
    if (!graph) return { nodes: [] as TopoNodeRaw[], edges: [] as TopoEdgeRaw[] }
    return showRS ? graph : collapseReplicaSets(graph.nodes, graph.edges)
  }, [graph, showRS])

  useEffect(() => {
    if (!graph) return
    let saved: Record<string, { x: number; y: number }> | null = null
    try { saved = JSON.parse(localStorage.getItem(posKey(clusterID, ns)) || 'null') } catch { saved = null }
    const { pos, headers } = buildLayeredLayout(view)
    const flowNodes: Node[] = [
      ...view.nodes.map((n) => ({
        id: n.id,
        position: saved?.[n.id] || pos.get(n.id) || { x: 0, y: 0 },
        type: 'k8sTopo',
        data: { kind: n.kind, name: n.name, status: n.status || '', sub: n.sub || (n.namespace ? `ns: ${n.namespace}` : '') },
      })),
      ...headers,
    ]
    // Service 的 selector 会同时匹配多个 Pod：每个 Service→Pod 边都带同一个 selector 文本。
    // 同一条边的多个分叉只保留一次标签，否则同一段文字会在同一列叠着渲染好几遍。
    const seenLabels = new Set<string>()
    const flowEdges: Edge[] = view.edges.map((e, i) => {
      const labelKey = e.label ? `${e.kind || ''}|${e.source}|${e.label}` : ''
      const showLabel = !!labelKey && !seenLabels.has(labelKey)
      if (showLabel) seenLabels.add(labelKey)
      return {
        id: 'e' + i, source: e.source, target: e.target,
        type: 'smoothstep',
        label: showLabel ? e.label : undefined,
        ...edgeVisual(e.kind),
        labelStyle: { fontSize: 10, fill: 'var(--text-dim)' },
        labelBgStyle: { fill: 'var(--surface-solid)', fillOpacity: 0.85 },
      }
    })
    setNodes(flowNodes); setEdges(flowEdges)
    setTimeout(() => { try { fitView({ padding: 0.06, minZoom: 0.55, maxZoom: 1.1, duration: 200 }) } catch { /* noop */ } }, 80)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view])

  // 点节点 → 高亮 2 跳邻域并放大到该邻域；再点一次/点空白取消
  useEffect(() => {
    if (!graph) return
    const keep = new Set<string>()
    if (focusId) {
      keep.add(focusId)
      let frontier = new Set<string>([focusId])
      for (let hop = 0; hop < 2; hop++) {
        const next = new Set<string>()
        for (const e of view.edges) {
          if (frontier.has(e.source) && !keep.has(e.target)) next.add(e.target)
          if (frontier.has(e.target) && !keep.has(e.source)) next.add(e.source)
        }
        next.forEach((x) => keep.add(x))
        frontier = next
      }
    }
    setNodes((nds) => nds.map((n) => {
      if (n.type === 'laneHead') return n
      return {
        ...n,
        style: focusId ? (keep.has(n.id) ? { boxShadow: '0 0 0 3px color-mix(in srgb, var(--accent) 40%, transparent)', borderRadius: 6 } : { opacity: 0.22 }) : undefined,
      }
    }))
    setEdges((eds) => eds.map((e) => {
      const base = (e.style || {}) as any
      if (!focusId) return { ...e, style: { ...base, opacity: 0.75, strokeWidth: 1.4 } }
      const on = keep.has(e.source) && keep.has(e.target)
      return { ...e, style: { ...base, opacity: on ? 1 : 0.1, strokeWidth: on ? 2 : 1.4 } }
    }))
    if (focusId) {
      const ids = [...keep].map((id) => ({ id }))
      setTimeout(() => { try { fitView({ nodes: ids, padding: 0.35, maxZoom: 1.15, duration: 250 }) } catch { /* noop */ } }, 30)
    }
  }, [focusId, view])

  const clearFocus = useCallback(() => {
    setFocusId('')
    setTimeout(() => { try { fitView({ padding: 0.06, minZoom: 0.55, maxZoom: 1.1, duration: 200 }) } catch { /* noop */ } }, 60)
  }, [fitView])

  const persist = useCallback((_ev: any, node: Node) => {
    if (node.type === 'laneHead') return
    try {
      const k = posKey(clusterID, ns)
      const saved = JSON.parse(localStorage.getItem(k) || '{}')
      saved[node.id] = node.position
      localStorage.setItem(k, JSON.stringify(saved))
    } catch { /* ignore */ }
  }, [clusterID, ns])

  const doExport = useCallback(async (fmt: 'png' | 'svg') => {
    const el = wrapRef.current?.querySelector('.react-flow__viewport')?.parentElement as HTMLElement | null
    if (!el) return
    const fn = fmt === 'png' ? toPng : toSvg
    const dataUrl = await fn(el, {
      backgroundColor: '#ffffff',
      filter: (n: any) => !(n.classList?.contains('react-flow__minimap') || n.classList?.contains('react-flow__controls')),
    })
    const a = document.createElement('a')
    a.href = dataUrl
    a.download = `k8s-topology.${fmt}`
    a.click()
  }, [])

  const stats = useMemo(() => {
    if (!graph) return ''
    return `${view.nodes.length} 节点 · ${view.edges.length} 条关系`
  }, [graph, view])

  return (
    <div className="card k8s-table-card">
      <div className="card-head k8s-card-head">
        <div className="k8s-head-left">
          <span className="k8s-res-title">资源拓扑</span>
          <span className="dim k8s-res-hint">入口 → 服务 → 工作负载 → Pod → 存储 / 节点</span>
          <span className="pill pill-sub">{loading ? '加载中…' : stats || '无数据'}</span>
        </div>
        <div className="k8s-head-actions">
          <select className="input sel" value={ns} onChange={(e) => setNs(e.target.value)} style={{ width: 130 }}>
            <option value="all">全部命名空间</option>
            {namespaces.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
          <label className="dim" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: '0.75rem', whiteSpace: 'nowrap', cursor: 'pointer' }}
            title="默认隐藏 ReplicaSet（Deployment/STS 直接连 Pod）；勾选后展开中间层">
            <input type="checkbox" checked={showRS} onChange={(e) => setShowRS(e.target.checked)} /> ReplicaSet
          </label>
          <button className="btn-glass-soft btn-glass-soft-sm" onClick={clearFocus} title="缩放回全图">全览</button>
          <button className="btn-glass-soft btn-glass-soft-sm" onClick={load}>刷新</button>
          <button className="btn-glass-soft btn-glass-soft-sm" onClick={() => doExport('svg')}>导出 SVG</button>
          <button className="btn-glass-soft btn-glass-soft-sm" onClick={() => doExport('png')}>导出 PNG</button>
          <button className="btn-glass-soft btn-glass-soft-sm" title="清空本图保存的布局，恢复自动排列"
            onClick={() => { try { localStorage.removeItem(posKey(clusterID, ns)) } catch { /* */ } setGraph((g) => (g ? { ...g } : g)) }}>重置布局</button>
        </div>
      </div>
      {err && <div className="banner banner-err">{err}</div>}
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <div ref={wrapRef} style={{ flex: 1, minHeight: 360, border: '1px solid var(--border)', borderRadius: 6, overflow: 'hidden', position: 'relative' }}>
          {!loading && graph && view.nodes.length === 0 && (
            <div className="dim" style={{ padding: '2rem', textAlign: 'center' }}>该命名空间下没有可展示的资源</div>
          )}
          <ReactFlow
            nodes={nodes}
            edges={edges}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onNodeDragStop={persist}
            onNodeClick={(_e: any, n: Node) => { if (n.type === 'laneHead') return; if (focusId === n.id) clearFocus(); else setFocusId(n.id) }}
            onPaneClick={() => { if (focusId) clearFocus() }}
            nodeTypes={NODE_TYPES}
            fitView
            minZoom={0.2}
            maxZoom={2}
            proOptions={{ hideAttribution: true }}
          >
            <Background gap={18} />
            <Controls showInteractive={false} />
            <MiniMap pannable zoomable style={{ width: 140, height: 90 }} />
          </ReactFlow>
        </div>
      </div>
    </div>
  )
}

export default function K8sTopology(props: Props) {
  return (
    <ReactFlowProvider>
      <TopoInner {...props} />
    </ReactFlowProvider>
  )
}
