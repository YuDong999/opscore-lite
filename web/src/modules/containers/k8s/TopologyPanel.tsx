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
import { copyText } from '../../../lib/clipboard'

interface TopoNodeRaw {
  id: string
  kind: string
  name: string
  namespace?: string
  status?: string
  sub?: string
  labels?: Record<string, string>
  selector?: Record<string, string>
}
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
  configmap: { label: 'ConfigMap', color: '#0ea5e9' },
  secret: { label: 'Secret', color: '#e11d48' },
  serviceaccount: { label: 'ServiceAccount', color: '#64748b' },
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
  pod: 3,
  configmap: 4, secret: 4, serviceaccount: 4,
  pvc: 5, pv: 6, storageclass: 7,
  node: 8, hpa: 9, netpol: 9,
}
const LANE_TITLE: Record<number, string> = {
  0: '入口', 1: '服务', 2: '工作负载', 3: 'Pod', 4: '配置', 5: 'PVC', 6: 'PV', 7: 'StorageClass', 8: '节点', 9: '策略',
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
}
const EDGE_KIND_LABEL: Record<string, string> = {
  owns: '归属', selector: '选择器', route: '路由', mount: '挂载', bind: '绑定', scale: '扩缩容', policy: '策略', config: '配置引用',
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

// 节点 kind → 后端 /api/.../k8s/yaml 的 res 参数
const RES_OF_KIND: Record<string, string> = {
  deployment: 'deployments', replicaset: 'replicasets', statefulset: 'statefulsets', daemonset: 'daemonsets',
  job: 'jobs', cronjob: 'cronjobs', pod: 'pods', service: 'services', ingress: 'ingresses',
  pvc: 'persistentvolumeclaims', pv: 'persistentvolumes', storageclass: 'storageclasses', node: 'nodes',
  hpa: 'horizontalpodautoscalers', netpol: 'networkpolicies', configmap: 'configmaps', secret: 'secrets',
  serviceaccount: 'serviceaccounts',
}
// 标签检索命中的 Kind 名 → 拓扑节点 kind
const HIT_KIND_TO_NODE: Record<string, string> = {
  PersistentVolumeClaim: 'pvc', PersistentVolume: 'pv', StorageClass: 'storageclass',
  HorizontalPodAutoscaler: 'hpa', NetworkPolicy: 'netpol',
}

interface LabelHit { kind: string; res: string; namespace?: string; name: string }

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

// 节点详情抽屉：点击标签可全集群检索；关系列表可点击跳到相邻节点；底部按需拉取 YAML。
function TopoDetail({ node, nodes, edges, clusterID, onClose, onSelect, onLabel }: {
  node: TopoNodeRaw
  nodes: TopoNodeRaw[]
  edges: TopoEdgeRaw[]
  clusterID: string
  onClose: () => void
  onSelect: (id: string) => void
  onLabel: (key: string, value: string) => void
}) {
  const [yaml, setYaml] = useState('')
  const [yamlBusy, setYamlBusy] = useState(true)
  const [yamlErr, setYamlErr] = useState('')

  useEffect(() => {
    const res = RES_OF_KIND[node.kind]
    if (!res) { setYamlBusy(false); setYamlErr('该类型暂不支持 YAML 查看'); return }
    let alive = true
    setYamlBusy(true); setYamlErr(''); setYaml('')
    getJSON<{ ok: boolean; yaml?: string; error?: string }>(
      `/api/plugins/containers/k8s/yaml?cluster=${encodeURIComponent(clusterID)}&res=${res}&ns=${encodeURIComponent(node.namespace || '')}&name=${encodeURIComponent(node.name)}`,
    ).then((d) => {
      if (!alive) return
      if (d.ok && typeof d.yaml === 'string') setYaml(d.yaml)
      else setYamlErr(d.error || 'YAML 加载失败')
    }).catch((e: any) => { if (alive) setYamlErr(String(e?.message || e)) })
      .finally(() => { if (alive) setYamlBusy(false) })
    return () => { alive = false }
  }, [node.id, clusterID])

  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes])
  const incoming = useMemo(() => edges.filter((e) => e.target === node.id), [edges, node.id])
  const outgoing = useMemo(() => edges.filter((e) => e.source === node.id), [edges, node.id])
  const meta = KIND_META[node.kind] || { label: node.kind, color: 'var(--accent)' }
  const labels = visibleLabels(node.labels)
  const sel = node.selector && Object.keys(node.selector).length ? Object.entries(node.selector) : []

  const relRow = (e: TopoEdgeRaw, otherId: string) => {
    const other = byId.get(otherId)
    if (!other) return null
    const om = KIND_META[other.kind] || { label: other.kind, color: 'var(--accent)' }
    return (
      <button key={otherId + '|' + (e.kind || '')} type="button" onClick={() => onSelect(otherId)}
        style={{ display: 'flex', alignItems: 'center', gap: 6, width: '100%', textAlign: 'left', border: 'none', background: 'transparent', padding: '3px 4px', fontSize: 11, color: 'var(--text)', cursor: 'pointer', borderRadius: 4 }}
        onMouseEnter={(ev) => { ev.currentTarget.style.background = 'var(--row-hover)' }}
        onMouseLeave={(ev) => { ev.currentTarget.style.background = 'transparent' }}>
        <span style={{ width: 5, height: 5, borderRadius: '50%', background: om.color, flexShrink: 0 }} />
        <span style={{ color: 'var(--text-dim)', flexShrink: 0 }}>{om.label}</span>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{other.name}</span>
        <span style={{ marginLeft: 'auto', color: 'var(--text-dim)', fontSize: 10, flexShrink: 0 }}>{EDGE_KIND_LABEL[e.kind || ''] || e.kind}</span>
      </button>
    )
  }

  return (
    <div className="k8s-topo-detail" style={{
      position: 'absolute', top: 8, right: 8, bottom: 8, width: 350, maxWidth: 'calc(100% - 16px)',
      display: 'flex', flexDirection: 'column', background: 'var(--surface-solid)', border: '1px solid var(--border)',
      borderRadius: 10, boxShadow: 'var(--shadow)', zIndex: 20, overflow: 'hidden', fontSize: 12,
    }} onClick={(e) => e.stopPropagation()}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 12px', borderBottom: '1px solid var(--border)' }}>
        <span style={{ flexShrink: 0, fontSize: 10, fontWeight: 700, color: meta.color }}>{meta.label}</span>
        <span style={{ fontWeight: 650, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={node.name}>{node.name}</span>
        <button className="btn-glass-soft btn-glass-soft-sm" style={{ marginLeft: 'auto', flexShrink: 0 }} onClick={onClose}>✕</button>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: '8px 12px 12px' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 12px', color: 'var(--text-dim)', fontSize: 11, marginBottom: 8 }}>
          {node.namespace && <span>命名空间 <b style={{ color: 'var(--text)' }}>{node.namespace}</b></span>}
          {node.status && <span>状态 <b style={{ color: 'var(--text)' }}>{node.status}</b></span>}
          {node.sub && <span>摘要 <b style={{ color: 'var(--text)' }}>{node.sub}</b></span>}
        </div>

        {sel.length > 0 && (
          <div style={{ marginBottom: 8 }}>
            <div style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--text-dim)', marginBottom: 4 }}>选择器</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              {sel.map(([k, v]) => (
                <button key={k} type="button" className="k8s-topo-chip" onClick={() => onLabel(k, v)} title="点击查看带该标签的全部资源">{k}={v}</button>
              ))}
            </div>
          </div>
        )}

        {labels.length > 0 && (
          <div style={{ marginBottom: 8 }}>
            <div style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--text-dim)', marginBottom: 4 }}>标签</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              {labels.map(([k, v]) => (
                <button key={k} type="button" className="k8s-topo-chip" onClick={() => onLabel(k, v)} title="点击查看带该标签的全部资源">{k}={v}</button>
              ))}
            </div>
          </div>
        )}

        {(incoming.length + outgoing.length) > 0 && (
          <div style={{ marginBottom: 8 }}>
            <div style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--text-dim)', marginBottom: 2 }}>
              关系 <span style={{ fontWeight: 400 }}>{incoming.length + outgoing.length}</span>
            </div>
            {incoming.length > 0 && (
              <div>
                <div style={{ fontSize: 10, color: 'var(--text-dim)', margin: '3px 0 1px' }}>上游 · 指向本对象</div>
                {incoming.map((e) => relRow(e, e.source))}
              </div>
            )}
            {outgoing.length > 0 && (
              <div>
                <div style={{ fontSize: 10, color: 'var(--text-dim)', margin: '3px 0 1px' }}>下游 · 本对象指向</div>
                {outgoing.map((e) => relRow(e, e.target))}
              </div>
            )}
          </div>
        )}

        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 10.5, fontWeight: 600, color: 'var(--text-dim)', marginBottom: 4 }}>
            YAML
            {yaml && (
              <button className="btn-glass-soft btn-glass-soft-sm" style={{ marginLeft: 'auto' }} onClick={() => { void copyText(yaml) }}>复制</button>
            )}
          </div>
          {yamlBusy
            ? <div style={{ color: 'var(--text-dim)' }}>加载中…</div>
            : yamlErr
              ? <div className="banner banner-err" style={{ margin: 0 }}>{yamlErr}</div>
              : <pre style={{
                  margin: 0, padding: '6px 8px', borderRadius: 6, border: '1px solid var(--border)',
                  background: 'var(--editor-surface)', fontSize: 10.5, lineHeight: 1.5, overflow: 'auto',
                  maxHeight: 340, whiteSpace: 'pre', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', color: 'var(--text)',
                }}>{yaml}</pre>}
        </div>
      </div>
    </div>
  )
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
  const [labelFilter, setLabelFilter] = useState<{ key: string; value: string } | null>(null)
  const [labelHits, setLabelHits] = useState<LabelHit[] | null>(null)
  const [labelBusy, setLabelBusy] = useState(false)
  const [labelErr, setLabelErr] = useState('')
  const { fitView } = useReactFlow()
  const wrapRef = useRef<HTMLDivElement>(null)
  // 卡片标签点击 → 打开标签检索(用 ref 让节点 data 拿到稳定入口)
  const openLabelRef = useRef<(key: string, value: string) => void>(() => {})
  openLabelRef.current = (key: string, value: string) => { setLabelFilter({ key, value }) }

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
    setTimeout(() => { try { fitView({ padding: 0.06, minZoom: 0.25, maxZoom: 1.1, duration: 200 }) } catch { /* noop */ } }, 60)
  }, [fitView])

  // 标签检索：点击节点/卡片上的标签 chip 时触发
  useEffect(() => {
    if (!labelFilter) { setLabelHits(null); setLabelErr(''); return }
    let alive = true
    setLabelBusy(true); setLabelErr(''); setLabelHits(null)
    const nsQ = ns === 'all' ? '' : `&ns=${encodeURIComponent(ns)}`
    getJSON<{ ok: boolean; hits?: LabelHit[]; error?: string }>(
      `/api/plugins/containers/k8s/label-search?cluster=${encodeURIComponent(clusterID)}&label=${encodeURIComponent(labelFilter.key + '=' + labelFilter.value)}${nsQ}`,
    ).then((d) => {
      if (!alive) return
      if (d.ok) setLabelHits(d.hits || [])
      else setLabelErr(d.error || '标签查询失败')
    }).catch((e: any) => { if (alive) setLabelErr(String(e?.message || e)) })
      .finally(() => { if (alive) setLabelBusy(false) })
    return () => { alive = false }
  }, [labelFilter, clusterID, ns])

  const hitNodeId = (h: LabelHit) => {
    const kind = HIT_KIND_TO_NODE[h.kind] || h.kind.toLowerCase()
    return `${kind}/${h.namespace || ''}/${h.name}`
  }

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

  const selected = useMemo(() => view.nodes.find((n) => n.id === focusId) || null, [view, focusId])

  return (
    <div className="card k8s-table-card">
      <div className="card-head k8s-card-head">
        <div className="k8s-head-left">
          <span className="k8s-res-title">资源拓扑</span>
          <span className="dim k8s-res-hint">入口 → 服务 → 工作负载 → Pod → 配置/存储/节点</span>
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
            onNodeClick={(_e: any, n: Node) => { if (n.type === 'laneHead') return; setFocusId(focusId === n.id ? '' : n.id) }}
            onPaneClick={() => { if (focusId) clearFocus(); if (labelFilter) setLabelFilter(null) }}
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

          {selected && (
            <TopoDetail
              key={selected.id}
              node={selected}
              nodes={view.nodes}
              edges={view.edges}
              clusterID={clusterID}
              onClose={() => setFocusId('')}
              onSelect={(id) => setFocusId(id)}
              onLabel={(k, v) => setLabelFilter({ key: k, value: v })}
            />
          )}

          {labelFilter && (
            <div className="k8s-topo-labelpanel" style={{
              position: 'absolute', left: 8, top: 8, width: 330, maxWidth: 'calc(100% - 16px)', maxHeight: 'calc(100% - 70px)',
              display: 'flex', flexDirection: 'column', background: 'var(--surface-solid)', border: '1px solid var(--border)',
              borderRadius: 10, boxShadow: 'var(--shadow)', zIndex: 21, overflow: 'hidden', fontSize: 12,
            }} onClick={(e) => e.stopPropagation()}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '8px 10px', borderBottom: '1px solid var(--border)' }}>
                <span style={{ fontWeight: 600 }}>标签 {labelFilter.key}={labelFilter.value}</span>
                <span className="dim" style={{ fontSize: 11 }}>{labelBusy ? '查询中…' : labelHits ? `${labelHits.length} 个资源` : ''}</span>
                <button className="btn-glass-soft btn-glass-soft-sm" style={{ marginLeft: 'auto' }} onClick={() => setLabelFilter(null)}>✕</button>
              </div>
              <div style={{ overflow: 'auto', padding: '4px 6px 8px' }}>
                {labelErr && <div className="banner banner-err" style={{ margin: '4px 0' }}>{labelErr}</div>}
                {labelHits && labelHits.length === 0 && <div className="dim" style={{ padding: '6px 4px' }}>没有资源带这个标签</div>}
                {labelHits && labelHits.map((h) => {
                  const id = hitNodeId(h)
                  const exists = view.nodes.some((n) => n.id === id)
                  return (
                    <button key={`${h.kind}/${h.namespace || ''}/${h.name}`} type="button"
                      disabled={!exists}
                      onClick={() => { setFocusId(id); setLabelFilter(null) }}
                      title={exists ? '在拓扑图中定位' : '该资源不在当前拓扑图里'}
                      style={{
                        display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left',
                        border: 'none', background: 'transparent', padding: '4px 6px', borderRadius: 4,
                        fontSize: 11.5, color: exists ? 'var(--text)' : 'var(--text-dim)',
                        cursor: exists ? 'pointer' : 'default',
                      }}>
                      <span style={{ color: 'var(--text-dim)', fontSize: 10, minWidth: 62 }}>{h.kind}</span>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{h.name}</span>
                      {h.namespace && <span style={{ marginLeft: 'auto', color: 'var(--text-dim)', fontSize: 10 }}>{h.namespace}</span>}
                    </button>
                  )
                })}
              </div>
            </div>
          )}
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
