// 资源拓扑图: 把 K8s 对象之间"谁连谁"画成**固定分层的结构图**
//   入口(Ingress) → 服务(Service) → 工作负载(Deployment/STS/DS/Job/CronJob) → Pod
//   → 配置(ConfigMap/Secret/ServiceAccount) / 存储(PVC→PV→SC) / 节点(Node)
//   策略(HPA / NetworkPolicy) 单独放最后一列
// 每列只放一类对象、列头写层名；默认折叠掉 ReplicaSet（工作负载直接连 Pod），需要时勾选再看。
// 节点 = 每个 K8s 对象一条；边 = 一跳直接关系（ownerReference / label selector / 字段引用）。
// 点击节点打开详情抽屉：标签 / 上下游关系 / YAML；点击标签按 label 检索全集群资源。
// 画布仍用 ReactFlow（同 dbmanager ER 图同一套依赖），拖放位置存 localStorage，可导出 SVG/PNG。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import ReactFlow, {
  Background, Controls, MiniMap, useNodesState, useEdgesState, useReactFlow, ReactFlowProvider,
  Handle, Position, MarkerType, type Node, type Edge,
} from 'reactflow'
import 'reactflow/dist/style.css'
import { toPng, toSvg } from 'html-to-image'
import { getJSON } from '../../../api/client'

interface TopoNodeRaw {
  id: string
  kind: string
  name: string
  namespace?: string
  status?: string
  sub?: string
  labels?: Record<string, string>
  selector?: Record<string, string>
  /** 虚拟“标签”节点: 对应的 label 键/值 */
  labelKey?: string
  labelValue?: string
}
interface TopoEdgeRaw { source: string; target: string; label?: string; kind?: string }

const KIND_META: Record<string, { label: string; color: string }> = {
  ingress: { label: 'Ingress', color: '#f59e0b' },
  ingressclass: { label: 'IngressClass', color: '#f59e0b' },
  service: { label: 'Service', color: '#22c55e' },
  endpointslice: { label: 'EndpointSlice', color: '#22c55e' },
  deployment: { label: 'Deployment', color: '#6366f1' },
  replicaset: { label: 'ReplicaSet', color: '#818cf8' },
  statefulset: { label: 'StatefulSet', color: '#6366f1' },
  daemonset: { label: 'DaemonSet', color: '#6366f1' },
  job: { label: 'Job', color: '#6366f1' },
  cronjob: { label: 'CronJob', color: '#6366f1' },
  pod: { label: 'Pod', color: '#06b6d4' },
  configmap: { label: 'ConfigMap', color: '#0ea5e9' },
  secret: { label: 'Secret', color: '#e11d48' },
  serviceaccount: { label: 'ServiceAccount', color: '#64748b' },
  pvc: { label: 'PVC', color: '#a855f7' },
  pv: { label: 'PV', color: '#a855f7' },
  storageclass: { label: 'StorageClass', color: '#a855f7' },
  node: { label: 'Node', color: '#64748b' },
  hpa: { label: 'HPA', color: '#f97316' },
  netpol: { label: 'NetworkPolicy', color: '#ef4444' },
  label: { label: '标签', color: '#14b8a6' },
}

// 固定层序（列）。同一层里可放多个 kind（如 工作负载 列含 Deployment/STS/DS/Job/CronJob）。
const LAYER_OF: Record<string, number> = {
  ingress: 0, ingressclass: 0, service: 1, endpointslice: 1.5,
  deployment: 2, statefulset: 2, daemonset: 2, job: 2, cronjob: 2, replicaset: 2,
  pod: 3,
  configmap: 4, secret: 4, serviceaccount: 4,
  pvc: 5, pv: 6, storageclass: 7,
  node: 8, hpa: 9, netpol: 9,
  label: 10,
}
const LANE_TITLE: Record<number, string> = {
  0: '入口', 1: '服务', 1.5: '端点', 2: '工作负载', 3: 'Pod', 4: '配置', 5: 'PVC', 6: 'PV', 7: 'StorageClass', 8: '节点', 9: '策略', 10: '标签',
}
// 边语义配色：归属=accent / 选择器=绿 / 路由=橙 / 挂载=紫 / 绑定=灰虚线 / 扩缩=橙虚线 / 策略=红虚线 / 配置引用=青
const EDGE_STYLE: Record<string, { color: string; dash?: string }> = {
  owns: { color: 'var(--accent)' },
  selector: { color: '#22c55e' },
  route: { color: '#f59e0b' },
  mount: { color: '#a855f7' },
  bind: { color: '#94a3b8', dash: '5 4' },
  scale: { color: '#f97316', dash: '4 3' },
  policy: { color: '#ef4444', dash: '3 3' },
  config: { color: '#0d9488' },
  label: { color: '#14b8a6', dash: '2 3' },
  endpoint: { color: '#16a34a', dash: '2 2' },
}
const EDGE_KIND_LABEL: Record<string, string> = {
  owns: '归属', selector: '选择器', route: '路由', mount: '挂载', bind: '绑定', scale: '扩缩容', policy: '策略', config: '配置引用', label: '标签', endpoint: '端点',
}

const NODE_W = 200
const NODE_H = 80
const V_GAP = 14
const COL_STEP = NODE_W + 90   // 列宽 + 列间距
const LANE_HEAD_GAP = 34

// v3: 加入 配置(ConfigMap/Secret/ServiceAccount) 列后旧坐标失效，换 key 重新自动布局
const posKey = (clusterID: string, ns: string) => `k8s-topo-pos3:${clusterID}:${ns}`

// 这些 label 只是控制器记账用，不在卡片上展示
const HIDDEN_LABEL_KEYS = new Set([
  'pod-template-hash', 'controller-revision-hash', 'pod-template-generation', 'statefulset.kubernetes.io/pod-name',
])

function visibleLabels(labels?: Record<string, string>): [string, string][] {
  if (!labels) return []
  return Object.entries(labels).filter(([k]) => !HIDDEN_LABEL_KEYS.has(k))
}

// ── 焦点视图 ────────────────────────────────────────────────────────────────
// 主图双击节点 → 以该节点为焦点，展开它的一跳上下游(含虚拟“标签”节点)；
// 双击标签节点(或节点卡片上的标签 chip) → 该标签标记的所有资源。
type TopoFocus = { kind: 'node'; id: string } | { kind: 'label'; key: string; value: string }

const labelNodeId = (key: string, value: string) => `label:${key}=${value}`

// ── 目标锁定 ────────────────────────────────────────────────────────────────
// 锁定不依赖 Pod 名/节点/UID，而是用「标签选择器」这种跨 Deployment/StatefulSet/换节点的稳定标识：
// 重建 Pod、滚动更新、迁移节点后，仍可按同一个 label 直接定位回该目标。
type TargetLock =
  | { kind: 'label'; key: string; value: string }
  | { kind: 'node'; id: string; title: string }

const lockStorageKey = (clusterID: string) => `k8s-topo-lock:v1:${clusterID}`

const LOCK_LABEL_PREF = ['app.kubernetes.io/name', 'app', 'app.kubernetes.io/instance', 'k8s-app', 'app.kubernetes.io/component']

function lockLabelOf(n: TopoNodeRaw): { key: string; value: string } | null {
  const pairs: [string, string][] = []
  if (n.selector) pairs.push(...Object.entries(n.selector))
  pairs.push(...visibleLabels(n.labels))
  for (const k of LOCK_LABEL_PREF) {
    const hit = pairs.find(([kk]) => kk === k)
    if (hit) return { key: hit[0], value: hit[1] }
  }
  return pairs.length ? { key: pairs[0][0], value: pairs[0][1] } : null
}

function nodeHasLabel(n: TopoNodeRaw, key: string, value: string): boolean {
  return n.labels?.[key] === value || n.selector?.[key] === value
}

function buildFocusView(base: { nodes: TopoNodeRaw[]; edges: TopoEdgeRaw[] }, focus: TopoFocus | null): { nodes: TopoNodeRaw[]; edges: TopoEdgeRaw[] } {
  if (!focus) return base
  if (focus.kind === 'node') {
    const center = base.nodes.find((n) => n.id === focus.id)
    if (!center) return { nodes: [], edges: [] }
    const keep = new Set<string>([center.id])
    for (const e of base.edges) {
      if (e.source === center.id) keep.add(e.target)
      if (e.target === center.id) keep.add(e.source)
    }
    const nodes = base.nodes.filter((n) => keep.has(n.id))
    const edges = base.edges.filter((e) => keep.has(e.source) && keep.has(e.target))
    const seen = new Set(edges.map((e) => `${e.source}→${e.target}`))
    const addEdge = (source: string, target: string) => {
      const k = `${source}→${target}`
      if (seen.has(k)) return
      seen.add(k)
      edges.push({ source, target, kind: 'label' })
    }
    // 焦点节点的 labels(metadata.labels + selector) → 虚拟标签节点
    const labelPairs = new Map<string, string>()
    for (const [k, v] of visibleLabels(center.labels)) labelPairs.set(k, v)
    for (const [k, v] of Object.entries(center.selector || {})) labelPairs.set(k, v)
    for (const [k, v] of labelPairs) {
      const id = labelNodeId(k, v)
      const count = base.nodes.filter((n) => nodeHasLabel(n, k, v)).length
      nodes.push({ id, kind: 'label', name: `${k}=${v}`, status: `${count} 个资源`, sub: '标签', labelKey: k, labelValue: v })
      addEdge(center.id, id)
      for (const n of nodes) {
        if (n.id !== center.id && n.id !== id && nodeHasLabel(n, k, v)) addEdge(id, n.id)
      }
    }
    return { nodes, edges }
  }
  // 标签焦点：所有带该标签(metadata.labels / selector)的资源 + 一个标签中心节点
  const matched = base.nodes.filter((n) => nodeHasLabel(n, focus.key, focus.value))
  const id = labelNodeId(focus.key, focus.value)
  const nodes: TopoNodeRaw[] = [
    { id, kind: 'label', name: `${focus.key}=${focus.value}`, status: `${matched.length} 个资源`, sub: '标签', labelKey: focus.key, labelValue: focus.value },
    ...matched,
  ]
  const ms = new Set(matched.map((n) => n.id))
  const edges: TopoEdgeRaw[] = matched.map((n) => ({ source: id, target: n.id, kind: 'label' }))
  for (const e of base.edges) if (ms.has(e.source) && ms.has(e.target)) edges.push(e)
  return { nodes, edges }
}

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
  const chips: [string, string][] = data.selector && Object.keys(data.selector).length
    ? Object.entries(data.selector as Record<string, string>)
    : visibleLabels(data.labels)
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
      <div style={{ padding: '0 6px 1px', fontSize: 10, color: 'var(--text-dim)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
        title={data.sub}>{data.sub || ' '}</div>
      {chips.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '0 6px 4px', overflow: 'hidden' }}>
          {chips.slice(0, 2).map(([k, v]) => (
            <button key={k} type="button"
              onClick={(e) => { e.stopPropagation(); data.onLabelClick?.(k, v) }}
              title={`点击查看带 ${k}=${v} 标签的全部资源`}
              style={{
                border: 'none', borderRadius: 4, padding: '0 4px', fontSize: 9.5, lineHeight: '15px',
                background: 'color-mix(in srgb, var(--accent) 14%, transparent)', color: 'var(--text-dim)',
                cursor: 'pointer', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '100%',
              }}>{k}={v}</button>
          ))}
          {chips.length > 2 && <span style={{ fontSize: 9.5, color: 'var(--text-dim)', flexShrink: 0 }}>+{chips.length - 2}</span>}
        </div>
      )}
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
  const [focusStack, setFocusStack] = useState<TopoFocus[]>([])
  const [lock, setLock] = useState<TargetLock | null>(null)
  const [nodes, setNodes, onNodesChange] = useNodesState([])
  const [edges, setEdges, onEdgesChange] = useEdgesState([])
  const { fitView } = useReactFlow()
  const wrapRef = useRef<HTMLDivElement>(null)
  // 卡片标签点击 → 进入该标签的焦点视图（用 ref 让节点 data 拿到稳定入口）
  const openLabelRef = useRef<(key: string, value: string) => void>(() => {})
  openLabelRef.current = (key: string, value: string) => { setFocusStack((s) => [...s, { kind: 'label', key, value }]) }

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
  useEffect(() => { setFocusId(''); setFocusStack([]) }, [clusterID])
  // 目标锁定按集群持久化：换集群读对应那条，页面刷新后仍可直接定位
  useEffect(() => {
    try {
      const raw = localStorage.getItem(lockStorageKey(clusterID))
      setLock(raw ? (JSON.parse(raw) as TargetLock) : null)
    } catch { setLock(null) }
  }, [clusterID])

  // 基础图：默认折叠 ReplicaSet（工作负载直接连 Pod）
  const baseView = useMemo(() => {
    if (!graph) return { nodes: [] as TopoNodeRaw[], edges: [] as TopoEdgeRaw[] }
    return showRS ? graph : collapseReplicaSets(graph.nodes, graph.edges)
  }, [graph, showRS])

  // 当前视图 = 基础图，或焦点钻取子图（双击节点/标签进入）
  const currentFocus: TopoFocus | null = focusStack.length > 0 ? focusStack[focusStack.length - 1] : null
  const view = useMemo(() => buildFocusView(baseView, currentFocus), [baseView, currentFocus])

  useEffect(() => {
    if (!graph) return
    let saved: Record<string, { x: number; y: number }> | null = null
    // 焦点视图按分层自动布局，不沿用主图的手动拖拽坐标
    if (focusStack.length === 0) {
      try { saved = JSON.parse(localStorage.getItem(posKey(clusterID, ns)) || 'null') } catch { saved = null }
    }
    const { pos, headers } = buildLayeredLayout(view)
    const flowNodes: Node[] = [
      ...view.nodes.map((n) => ({
        id: n.id,
        position: saved?.[n.id] || pos.get(n.id) || { x: 0, y: 0 },
        type: 'k8sTopo',
        data: {
          kind: n.kind, name: n.name, status: n.status || '', sub: n.sub || (n.namespace ? `ns: ${n.namespace}` : ''),
          labels: n.labels, selector: n.selector, onLabelClick: openLabelRef.current,
        },
      })),
      ...headers,
    ]
    const flowEdges: Edge[] = view.edges.map((e, i) => ({
      id: 'e' + i, source: e.source, target: e.target,
      type: 'smoothstep',
      ...edgeVisual(e.kind),
    }))
    setNodes(flowNodes); setEdges(flowEdges)
    setTimeout(() => { try { fitView({ padding: 0.06, minZoom: 0.25, maxZoom: 1.1, duration: 200 }) } catch { /* noop */ } }, 80)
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
    setFocusStack([])
    setTimeout(() => { try { fitView({ padding: 0.06, minZoom: 0.25, maxZoom: 1.1, duration: 200 }) } catch { /* noop */ } }, 60)
  }, [fitView])

  const saveLock = useCallback((next: TargetLock | null) => {
    setLock(next)
    try {
      if (next) localStorage.setItem(lockStorageKey(clusterID), JSON.stringify(next))
      else localStorage.removeItem(lockStorageKey(clusterID))
    } catch { /* ignore */ }
  }, [clusterID])

  const locateLock = useCallback(() => {
    if (!lock) return
    setFocusId('')
    if (ns !== 'all') setNs('all')
    if (lock.kind === 'label') setFocusStack([{ kind: 'label', key: lock.key, value: lock.value }])
    else setFocusStack([{ kind: 'node', id: lock.id }])
  }, [lock, ns])

  // 把当前焦点转成“锁定目标”：优先取标签(跨 Pod 重建/滚动更新稳定)，没有标签才退节点 id
  const lockCurrentFocus = useCallback(() => {
    const f = focusStack[focusStack.length - 1]
    if (!f) return
    if (f.kind === 'label') { saveLock({ kind: 'label', key: f.key, value: f.value }); return }
    const n = baseView.nodes.find((x) => x.id === f.id)
    if (!n) return
    const lab = lockLabelOf(n)
    if (lab) saveLock({ kind: 'label', key: lab.key, value: lab.value })
    else saveLock({ kind: 'node', id: n.id, title: `${(KIND_META[n.kind] || { label: n.kind }).label} ${n.name}` })
  }, [focusStack, baseView, saveLock])

  // 双击节点 → 以该节点为焦点开新拓扑图；双击标签节点 → 该标签标记的所有资源
  const enterFocus = useCallback((nodeId: string) => {
    const raw = view.nodes.find((n) => n.id === nodeId)
    if (!raw) return
    setFocusId('')
    if (raw.kind === 'label' && raw.labelKey !== undefined && raw.labelValue !== undefined) {
      setFocusStack((s) => [...s, { kind: 'label', key: raw.labelKey as string, value: raw.labelValue as string }])
    } else {
      setFocusStack((s) => [...s, { kind: 'node', id: raw.id }])
    }
  }, [view])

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

  const focusTitle = (f: TopoFocus): string => {
    if (f.kind === 'label') return `标签 ${f.key}=${f.value}`
    const n = baseView.nodes.find((x) => x.id === f.id)
    if (!n) return f.id
    return `${(KIND_META[n.kind] || { label: n.kind }).label} ${n.name}`
  }

  return (
    <div className="card k8s-table-card">
      <div className="card-head k8s-card-head">
        <div className="k8s-head-left">
          <span className="k8s-res-title">资源拓扑</span>
          <span className="dim k8s-res-hint">双击节点：以它为焦点展开上下游 · 双击标签：该标签的所有资源</span>
          <span className="pill pill-sub">{loading ? '加载中…' : stats || '无数据'}</span>
          {lock && (
            <span className="pill pill-sub" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              已锁定 {lock.kind === 'label' ? `${lock.key}=${lock.value}` : lock.title}
              <button className="btn-glass-soft btn-glass-soft-sm" style={{ padding: '0 6px' }} onClick={locateLock}
                title="按该稳定标识直接定位回目标">定位</button>
              <button className="btn-glass-soft btn-glass-soft-sm" style={{ padding: '0 6px' }} onClick={() => saveLock(null)}
                title="解除目标锁定">解除</button>
            </span>
          )}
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
      {focusStack.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', padding: '0 0 8px', fontSize: 12 }}>
          <button className="btn-glass-soft btn-glass-soft-sm" onClick={() => setFocusStack((s) => s.slice(0, -1))}>← 返回上一层</button>
          <button className="btn-glass-soft btn-glass-soft-sm" onClick={() => setFocusStack([])}>总览</button>
          <span className="dim">焦点：</span>
          {focusStack.map((f, i) => (
            <button key={i} type="button" className="btn-glass-soft btn-glass-soft-sm"
              style={{ fontWeight: i === focusStack.length - 1 ? 600 : 400 }}
              onClick={() => setFocusStack((s) => s.slice(0, i + 1))}
              title="回到这一层焦点">{focusTitle(f)}</button>
          ))}
          <button className="btn-glass-soft btn-glass-soft-sm" style={{ marginLeft: 'auto' }} onClick={lockCurrentFocus}
            title="按当前焦点的标签锁定为稳定目标（Pod 重建 / 滚动更新 / 换节点后仍可一键定位）">锁定此目标</button>
        </div>
      )}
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
            onNodeDragStop={(e, n) => { if (focusStack.length === 0) persist(e, n) }}
            onNodeClick={(_e: any, n: Node) => { if (n.type === 'laneHead') return; setFocusId(focusId === n.id ? '' : n.id) }}
            onNodeDoubleClick={(_e: any, n: Node) => { if (n.type === 'laneHead') return; enterFocus(n.id) }}
            onPaneClick={() => { if (focusId) setFocusId('') }}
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
