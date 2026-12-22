// ── 防火墙和网络 · 拓扑（ReactFlow 分层图，与 K8s 资源拓扑同风格）──
//   列: 本机/实体 → 本机网卡 → 网关/路由 → 各网段（发现的主机/设备） → 未归类网段
//   网段按 CIDR 最长前缀归属; 未匹配到已发现网段的设备收进「未归类」列。
//   交互: 单击节点高亮 2 跳邻域并放大; 双击节点以它为焦点展开 1 跳子图; 面包屑可返回。
//   另外保留 目录树 视图（tree /F 风格）与下方的 网段/路由表、发现的设备表。
//   轮询 30s: 内容签名一致时保持旧引用, 不打断拖拽/缩放; 噪音地址(广播/组播/链路本地)可切换隐藏。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import ReactFlow, {
  Background, Controls, useNodesState, useEdgesState, useReactFlow, ReactFlowProvider,
  Handle, Position, MarkerType, type Node, type Edge,
} from 'reactflow'
import 'reactflow/dist/style.css'
import { getJSON } from '../api/client'
import { useHost } from '../components/HostContext'

interface Segment { cidr: string; gateway?: string; iface?: string; via: string; localIp?: string; remoteOf?: string }
interface Device { ip: string; mac?: string; hostname?: string; segment?: string; source: string; type: string; online: boolean; inInventory: boolean; hostId?: string; alias?: string; entity?: string; iface?: string }
interface Link { from: string; to: string; type: string }
interface Topology { segments: Segment[]; devices: Device[]; links: Link[]; scanned: boolean; elapsed: string }

const keyOf = (d: Device) => d.type === 'entity' ? `entity:${d.hostname || '本机'}` : d.ip || `lldp:${d.hostname || ''}`

// 拓扑内容签名(剔除 elapsed): 轮询返回与现况一致时保持旧引用, 避免重排/打断拖拽
const topoSig = (d: Topology) => JSON.stringify([d.segments, d.devices, d.links])

// 噪音地址: 广播(.255/255.255.255.255) / 组播(224/239) / 链路本地(169.254)
const isNoiseIp = (ip?: string) =>
  !!ip && (ip === '255.255.255.255' || /\.255$/.test(ip) || /^(224|239)\./.test(ip) || /^169\.254\./.test(ip))

type NetKind = 'entity' | 'self' | 'nic' | 'gateway' | 'host' | 'offline' | 'switch'

const KIND_META: Record<NetKind, { label: string; color: string }> = {
  entity:  { label: '主机实体', color: '#8f7ce0' },
  self:    { label: '本机', color: '#7c9cff' },
  nic:     { label: '网卡', color: '#59b8e8' },
  gateway: { label: '网关/路由', color: '#f59e0b' },
  host:    { label: '主机', color: '#22c55e' },
  offline: { label: '离线', color: '#94a3b8' },
  switch:  { label: '交换机', color: '#e879f9' },
}
const KIND_ORDER: NetKind[] = ['entity', 'self', 'nic', 'gateway', 'host', 'offline', 'switch']

const isSelfDevice = (d: Device) => d.type === 'host' && d.source === 'local' && !d.iface

const kindOf = (d: Device): NetKind => {
  if (d.type === 'entity') return 'entity'
  if (d.type === 'gateway') return 'gateway'
  if (d.type === 'switch') return 'switch'
  if (d.source === 'local' && d.iface) return 'nic'
  if (isSelfDevice(d)) return 'self'
  return d.online ? 'host' : 'offline'
}

// 边类型 → 视觉: 路由黄实线 / 网卡蓝实线 / 上联紫虚线 / 可达灰细线
const EDGE_STYLE: Record<string, { color: string; width: number; opacity: number; dash?: string; label: string }> = {
  route:  { color: '#e6b450', width: 1.7, opacity: 0.85, label: '路由' },
  iface:  { color: '#59b8e8', width: 1.7, opacity: 0.8, label: '网卡' },
  uplink: { color: '#8f7ce0', width: 1.5, opacity: 0.7, dash: '5 4', label: '上联' },
  reach:  { color: '#94a3b8', width: 1, opacity: 0.32, label: '可达' },
}

const NODE_W = 176
const NODE_H = 68
const V_GAP = 12
const COL_STEP = NODE_W + 56
const LANE_HEAD_GAP = 34
const OTHER_LANE = '__other__'
const FIXED_LANES = ['root', 'nic', 'gw'] as const

interface RawNode {
  id: string
  kind: NetKind
  name: string
  status: string
  sub: string
  chips: string[]
  lane: string
  ipNum: number | null
}
interface RawEdge { from: string; to: string; type: string }
interface RawGraph { nodes: RawNode[]; edges: RawEdge[]; cidrs: string[] }

function ipNum(ip?: string): number | null {
  if (!ip) return null
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim())
  if (!m) return null
  const n = m.slice(1).map(Number)
  if (n.some((v) => v > 255)) return null
  return (((n[0] << 24) | (n[1] << 16) | (n[2] << 8) | n[3]) >>> 0)
}

function cidrContains(cidr: string, ip?: string): boolean {
  const [base, bitsRaw] = String(cidr).split('/')
  const bits = Number(bitsRaw)
  const b = ipNum(base)
  const x = ipNum(ip)
  if (b === null || x === null || !Number.isFinite(bits) || bits < 0 || bits > 32) return false
  if (bits === 0) return true
  const mask = (0xffffffff << (32 - bits)) >>> 0
  return (x & mask) === (b & mask)
}

// 设备归属网段: 优先后端给的 segment(命中已发现网段时), 否则 CIDR 最长前缀匹配; 都不中 → 未归类
function subnetOf(d: Device, cidrs: string[]): string {
  if (d.segment && cidrs.includes(d.segment)) return d.segment
  let best = ''
  let bestBits = -1
  for (const c of cidrs) {
    if (!cidrContains(c, d.ip)) continue
    const bits = Number(c.split('/')[1]) || 0
    if (bits > bestBits) { best = c; bestBits = bits }
  }
  return best || OTHER_LANE
}

function buildRaw(data: Topology | null, devices: Device[]): RawGraph {
  if (!data) return { nodes: [], edges: [], cidrs: [] }
  const cidrs = (data.segments || []).map((s) => s.cidr).filter(Boolean)
  const nodes: RawNode[] = []
  const seen = new Set<string>()
  for (const d of devices) {
    const id = keyOf(d)
    if (seen.has(id)) continue
    seen.add(id)
    const kind = kindOf(d)
    let lane = ''
    if (kind === 'entity' || kind === 'self') lane = 'root'
    else if (kind === 'nic') lane = 'nic'
    else if (kind === 'gateway' || kind === 'switch') lane = 'gw'
    else lane = subnetOf(d, cidrs)

    const name = kind === 'entity'
      ? (d.hostname || '本机')
      : (d.hostname || d.alias || d.ip || d.source || '设备')
    let sub = ''
    if (kind === 'entity') sub = '本机实体'
    else if (d.iface) sub = `${d.iface}${d.ip ? ' · ' + d.ip : ''}`
    else if (d.ip && name === d.ip) sub = d.mac || '—'
    else sub = `${d.ip || '—'}${d.mac ? ' · ' + d.mac : ''}`
    const status = kind === 'gateway' ? '网关'
      : kind === 'switch' ? 'LLDP'
      : d.online ? '在线' : '离线'
    const chips: string[] = []
    if (d.source) {
      chips.push(d.source === 'entity' ? '实体' : d.source === 'local' ? '本机' : d.source === 'remote' ? '远程' : d.source)
    }
    if (d.inInventory) chips.push('清单')
    nodes.push({ id, kind, name, status, sub, chips, lane, ipNum: ipNum(d.ip) })
  }
  const edges: RawEdge[] = []
  for (const l of data.links || []) {
    if (!seen.has(l.from) || !seen.has(l.to)) continue
    edges.push({ from: l.from, to: l.to, type: l.type })
  }
  return { nodes, edges, cidrs }
}

// 焦点视图: 以节点为中心只保留它和 1 跳邻居
function buildFocusView(base: RawGraph, focusId: string): RawGraph {
  if (!focusId || !base.nodes.some((n) => n.id === focusId)) return base
  const keep = new Set<string>([focusId])
  for (const e of base.edges) {
    if (e.from === focusId) keep.add(e.to)
    if (e.to === focusId) keep.add(e.from)
  }
  return {
    nodes: base.nodes.filter((n) => keep.has(n.id)),
    edges: base.edges.filter((e) => keep.has(e.from) && keep.has(e.to)),
    cidrs: base.cidrs,
  }
}

// 固定分栏布局: 列 = 网段/类别（只保留有节点的列），列内按 IP/名称排序，整列垂直居中
function buildLaneLayout(view: RawGraph, data: Topology | null) {
  const groups = new Map<string, RawNode[]>()
  for (const n of view.nodes) {
    if (!groups.has(n.lane)) groups.set(n.lane, [])
    groups.get(n.lane)!.push(n)
  }
  const order: string[] = []
  for (const k of FIXED_LANES) if (groups.has(k)) order.push(k)
  for (const s of data?.segments || []) if (groups.has(s.cidr) && !order.includes(s.cidr)) order.push(s.cidr)
  for (const k of groups.keys()) if (!order.includes(k)) order.push(k)

  const segMeta = new Map<string, Segment>()
  for (const s of data?.segments || []) segMeta.set(s.cidr, s)

  const pos = new Map<string, { x: number; y: number }>()
  const lanes: { title: string; sub?: string; count: number; ci: number }[] = []
  let maxH = 0
  order.forEach((lane, ci) => {
    const list = groups.get(lane)!
    list.sort((a, b) => {
      if (a.ipNum != null && b.ipNum != null && a.ipNum !== b.ipNum) return a.ipNum - b.ipNum
      return a.name.localeCompare(b.name)
    })
    const total = list.length * NODE_H + Math.max(0, list.length - 1) * V_GAP
    maxH = Math.max(maxH, total)
    list.forEach((n, i) => pos.set(n.id, { x: ci * COL_STEP, y: i * (NODE_H + V_GAP) - total / 2 }))

    let title = lane
    let sub: string | undefined
    if (lane === 'root') title = '本机 / 实体'
    else if (lane === 'nic') title = '本机网卡'
    else if (lane === 'gw') title = '网关 / 路由'
    else if (lane === OTHER_LANE) { title = '未归类网段'; sub = '未匹配到已发现网段' }
    else {
      const seg = segMeta.get(lane)
      if (seg) {
        title = seg.cidr
        sub = [
          seg.iface,
          seg.via === 'connected' ? '直连' : seg.via === 'static' ? '静态路由' : seg.via === 'remote' ? '远程' : seg.via,
          seg.gateway ? `网关 ${seg.gateway}` : '',
        ].filter(Boolean).join(' · ')
      }
    }
    lanes.push({ title, sub, count: list.length, ci })
  })

  const headers: Node[] = lanes.map((l) => ({
    id: 'lane:' + l.title,
    type: 'laneHead',
    position: { x: l.ci * COL_STEP, y: -maxH / 2 - LANE_HEAD_GAP },
    data: { title: l.title, sub: l.sub, count: l.count },
    draggable: false,
    selectable: false,
  }))
  return { pos, headers }
}

function NetTopoNode({ data }: { data: any }) {
  const meta = KIND_META[data.kind as NetKind] || { label: data.kind, color: 'var(--accent)' }
  const current = !!data.current
  return (
    <div style={{
      background: current ? 'color-mix(in srgb, var(--accent) 9%, var(--surface-solid))' : 'var(--surface-solid)',
      border: current ? '1.5px solid var(--accent)' : '1px solid var(--border)',
      borderLeft: `4px solid ${meta.color}`,
      borderRadius: 6, width: NODE_W, fontSize: 11.5, overflow: 'hidden',
      boxShadow: current ? '0 0 0 3px color-mix(in srgb, var(--accent) 24%, transparent)' : '0 1px 3px rgba(0,0,0,0.12)',
      cursor: 'pointer',
    }}>
      <div style={{ padding: '2px 6px 0', display: 'flex', alignItems: 'center', gap: 5 }}>
        <span style={{ fontSize: 9.5, fontWeight: 700, color: meta.color, letterSpacing: '.02em' }}>{meta.label}</span>
        <span style={{ marginLeft: 'auto', fontSize: current ? 9.5 : 10, fontWeight: current ? 700 : 400, color: current ? 'var(--accent)' : 'var(--text-dim)', whiteSpace: 'nowrap' }}>
          {current ? '当前主机' : data.status}
        </span>
      </div>
      <div style={{ padding: '1px 6px 0', fontWeight: 650, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
        title={data.name}>{data.name}</div>
      <div style={{ padding: '0 6px 1px', fontSize: 10, color: 'var(--text-dim)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
        title={data.sub}>{data.sub || ' '}</div>
      {data.chips && data.chips.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '0 6px 4px', overflow: 'hidden' }}>
          {data.chips.slice(0, 3).map((c: string, i: number) => (
            <span key={i} style={{
              borderRadius: 4, padding: '0 4px', fontSize: 9.5, lineHeight: '15px',
              background: 'color-mix(in srgb, var(--accent) 14%, transparent)', color: 'var(--text-dim)',
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '100%',
            }}>{c}</span>
          ))}
        </div>
      )}
      <Handles />
    </div>
  )
}

function LaneHead({ data }: { data: { title: string; sub?: string; count: number } }) {
  return (
    <div style={{ width: NODE_W, textAlign: 'center', pointerEvents: 'none' }} title={data.sub ? `${data.title} · ${data.sub}` : data.title}>
      <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', letterSpacing: '.04em' }}>{data.title}</span>
      <span style={{ fontSize: 10, color: 'var(--text-dim)', marginLeft: 4 }}>{data.count}</span>
      {data.sub && (
        <div style={{ fontSize: 9.5, color: 'var(--text-dim)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{data.sub}</div>
      )}
    </div>
  )
}

function Handles() {
  // 四个面都放 source / target 隐形 handle，供边按两点最短原则自动选出发点/落点
  const s = { width: 4, height: 4, minWidth: 0, minHeight: 0, border: 'none', background: 'transparent', opacity: 0, pointerEvents: 'none' as const }
  return (
    <>
      <Handle id="s-r" type="source" position={Position.Right} style={{ ...s, right: -2 }} />
      <Handle id="s-l" type="source" position={Position.Left} style={{ ...s, left: -2 }} />
      <Handle id="s-t" type="source" position={Position.Top} style={{ ...s, top: -2 }} />
      <Handle id="s-b" type="source" position={Position.Bottom} style={{ ...s, bottom: -2 }} />
      <Handle id="t-l" type="target" position={Position.Left} style={{ ...s, left: -2 }} />
      <Handle id="t-r" type="target" position={Position.Right} style={{ ...s, right: -2 }} />
      <Handle id="t-t" type="target" position={Position.Top} style={{ ...s, top: -2 }} />
      <Handle id="t-b" type="target" position={Position.Bottom} style={{ ...s, bottom: -2 }} />
    </>
  )
}

const NODE_TYPES = { netTopo: NetTopoNode, laneHead: LaneHead }

function edgeVisual(type: string) {
  const st = EDGE_STYLE[type] || EDGE_STYLE.reach
  const style: Record<string, any> = {
    stroke: st.color,
    strokeWidth: st.width,
    opacity: st.opacity,
    ...(st.dash ? { strokeDasharray: st.dash } : {}),
  }
  return {
    type: 'smoothstep',
    style,
    data: { baseOpacity: st.opacity, baseWidth: st.width },
    markerEnd: { type: MarkerType.ArrowClosed, width: 9, height: 9, color: st.color } as any,
  }
}

// 两点最短: 按两节点相对位置选最近的一对面(左右或上下)
function pickHandles(from: { x: number; y: number }, to: { x: number; y: number }) {
  const dx = to.x - from.x
  const dy = to.y - from.y
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0
      ? { sourceHandle: 's-r', targetHandle: 't-l' }
      : { sourceHandle: 's-l', targetHandle: 't-r' }
  }
  return dy >= 0
    ? { sourceHandle: 's-b', targetHandle: 't-t' }
    : { sourceHandle: 's-t', targetHandle: 't-b' }
}

// ===== 目录树（保留原 tree /F 视图） =====
interface TN { key: string; name: string; detail: string; kind: string; children: TN[] }

const treeLabel = (d: Device) => {
  if (d.type === 'entity') return d.hostname || '本机'
  if (d.source === 'local' && d.iface) {
    const short = d.iface.replace(/^VMware Network Adapter /, '').replace(/^Ethernet adapter /, '')
    return `${short} (${d.ip})`
  }
  return d.hostname || d.alias || d.ip || d.source
}

const treeKind = (d: Device) => {
  if (d.type === 'entity') return 'entity'
  if (isSelfDevice(d)) return 'self'
  if (d.type === 'gateway') return 'gateway'
  if (d.type === 'switch') return 'switch'
  if (d.source === 'local' && d.iface) return 'nic'
  return d.online ? 'host' : 'offline'
}

function TopoInner() {
  const { selected } = useHost()
  const url = selected?.id
    ? `/api/core/network/topology?host=${encodeURIComponent(selected.id)}`
    : '/api/core/network/topology'
  const [data, setData] = useState<Topology | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [scanning, setScanning] = useState(false)
  const [view, setView] = useState<'graph' | 'dir'>('graph')
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [showNoise, setShowNoise] = useState(false)
  const [focusId, setFocusId] = useState('')
  const [focusStack, setFocusStack] = useState<string[]>([])
  const [nodes, setNodes, onNodesChange] = useNodesState([])
  const [edges, setEdges, onEdgesChange] = useEdgesState([])
  const { fitView } = useReactFlow()
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let alive = true
    const load = () =>
      getJSON<Topology>(url)
        .then((d) => {
          if (!alive) return
          setData((prev) => (prev && topoSig(prev) === topoSig(d) ? prev : d))
          setError(null)
        })
        .catch((e) => alive && setError(e instanceof Error ? e.message : String(e)))
        .finally(() => alive && setLoading(false))
    load()
    const t = setInterval(load, 30000) // 对齐后端 30s 缓存 TTL
    return () => { alive = false; clearInterval(t) }
  }, [url])

  // 切换视角(主机)时重置焦点
  useEffect(() => { setFocusId(''); setFocusStack([]) }, [url])

  const rescan = () => {
    if (scanning) return
    setScanning(true)
    setLoading(true)
    getJSON<Topology>(`${url}${url.includes('?') ? '&' : '?'}force=1`)
      .then((d) => { setData((prev) => (prev && topoSig(prev) === topoSig(d) ? prev : d)); setError(null) })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => { setScanning(false); setLoading(false) })
  }

  // 噪音过滤后的设备列表(图/树/表三处同源)
  const devices = useMemo(
    () => (data ? (showNoise ? data.devices : data.devices.filter((d) => !isNoiseIp(d.ip))) : []),
    [data, showNoise],
  )

  const baseRaw = useMemo(() => buildRaw(data, devices), [data, devices])
  const focusNodeId = focusStack.length ? focusStack[focusStack.length - 1] : ''
  const rawView = useMemo(() => buildFocusView(baseRaw, focusNodeId), [baseRaw, focusNodeId])

  // 焦点失效(重新扫描后节点消失等) → 回总览
  useEffect(() => {
    if (!focusStack.length) return
    if (focusStack.some((id) => !baseRaw.nodes.some((n) => n.id === id))) setFocusStack([])
  }, [baseRaw, focusStack])

  const kindCounts = useMemo(() => {
    const m = new Map<NetKind, number>()
    for (const n of baseRaw.nodes) m.set(n.kind, (m.get(n.kind) || 0) + 1)
    return m
  }, [baseRaw])

  const focusTitle = (id: string) => baseRaw.nodes.find((n) => n.id === id)?.name || id

  // 视图/焦点变化 → 重建 ReactFlow 节点与边并 fitView
  useEffect(() => {
    const { pos, headers } = buildLaneLayout(rawView, data)
    const flowNodes: Node[] = [
      ...rawView.nodes.map((n) => ({
        id: n.id,
        position: pos.get(n.id) || { x: 0, y: 0 },
        type: 'netTopo',
        data: {
          kind: n.kind, name: n.name, status: n.status, sub: n.sub, chips: n.chips,
          current: n.kind === 'self' || n.kind === 'entity',
        },
      })),
      ...headers,
    ]
    const flowEdges: Edge[] = rawView.edges.map((e, i) => ({
      id: 'e' + i, source: e.from, target: e.to,
      ...pickHandles(pos.get(e.from) || { x: 0, y: 0 }, pos.get(e.to) || { x: 0, y: 0 }),
      ...edgeVisual(e.type),
    }))
    setNodes(flowNodes)
    setEdges(flowEdges)
    setTimeout(() => { try { fitView({ padding: 0.06, minZoom: 0.2, maxZoom: 1.2, duration: 200 }) } catch { /* noop */ } }, 80)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rawView])

  // 单击节点 → 高亮 2 跳邻域并放大；再点一次/点空白取消
  useEffect(() => {
    if (!data) return
    const keep = new Set<string>()
    if (focusId) {
      keep.add(focusId)
      let frontier = new Set<string>([focusId])
      for (let hop = 0; hop < 2; hop++) {
        const next = new Set<string>()
        for (const e of rawView.edges) {
          if (frontier.has(e.from) && !keep.has(e.to)) next.add(e.to)
          if (frontier.has(e.to) && !keep.has(e.from)) next.add(e.from)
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
      const baseO = e.data?.baseOpacity ?? 0.75
      const baseW = e.data?.baseWidth ?? 1.4
      if (!focusId) return { ...e, style: { ...e.style, opacity: baseO, strokeWidth: baseW } }
      const on = keep.has(e.source) && keep.has(e.target)
      return { ...e, style: { ...e.style, opacity: on ? 1 : 0.08, strokeWidth: on ? 2 : baseW } }
    }))
    if (focusId) {
      const ids = [...keep].map((id) => ({ id }))
      setTimeout(() => { try { fitView({ nodes: ids, padding: 0.35, maxZoom: 1.25, duration: 250 }) } catch { /* noop */ } }, 30)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusId, rawView])

  const clearFocus = useCallback(() => {
    setFocusId('')
    setFocusStack([])
    setTimeout(() => { try { fitView({ padding: 0.06, minZoom: 0.2, maxZoom: 1.2, duration: 200 }) } catch { /* noop */ } }, 60)
  }, [fitView])

  // 双击节点 → 以该节点为焦点展开 1 跳子图
  const enterFocus = useCallback((nodeId: string) => {
    setFocusId('')
    setFocusStack((s) => (s[s.length - 1] === nodeId ? s : [...s, nodeId]))
  }, [])

  // 切回图视图时重新适配
  useEffect(() => {
    if (view !== 'graph') return
    setTimeout(() => { try { fitView({ padding: 0.06, minZoom: 0.2, maxZoom: 1.2, duration: 200 }) } catch { /* noop */ } }, 80)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view])

  // ===== 目录树数据 =====
  const tree = useMemo(() => {
    if (!data || devices.length === 0) return [] as TN[]
    const byKey = new Map<string, Device>()
    devices.forEach((d) => byKey.set(keyOf(d), d))
    const kept = new Set(byKey.keys())
    const liveLinks = data.links.filter((l) => kept.has(l.from) && kept.has(l.to))
    let root: Device | undefined = devices.find((d) => d.type === 'entity')
    if (!root) root = devices.find((d) => isSelfDevice(d))
    if (!root) return [] as TN[]
    let selfKey: string | null = null
    if (isSelfDevice(root)) {
      selfKey = keyOf(root)
      const gwLink = liveLinks.find((l) => (l.from === selfKey || l.to === selfKey) && l.type === 'route')
      if (gwLink) {
        const gwKey = gwLink.from === selfKey ? gwLink.to : gwLink.from
        const gw = byKey.get(gwKey)
        if (gw && gw.type === 'gateway') root = gw
      }
    }

    const adj = new Map<string, { to: string; type: string }[]>()
    const pushEdge = (a: string, b: string, t: string) => {
      if (!adj.has(a)) adj.set(a, [])
      if (!adj.has(b)) adj.set(b, [])
      adj.get(a)!.push({ to: b, type: t })
      adj.get(b)!.push({ to: a, type: t })
    }
    liveLinks.forEach((l) => pushEdge(l.from, l.to, l.type))

    const EDGE_PRIO: Record<string, number> = { iface: 0, route: 1, reach: 2, uplink: 3 }
    const entityDev = devices.find((d) => d.type === 'entity')
    const entityK = entityDev ? keyOf(entityDev) : null
    const isLocalIface = new Set<string>()
    const isGateway = new Set<string>()
    const subnetOfHost = new Map<string, string>()
    devices.forEach((d) => {
      const k = keyOf(d)
      if (d.source === 'local' && d.iface) isLocalIface.add(k)
      if (d.type === 'gateway') isGateway.add(k)
    })
    const setSubnet = (host: string, gw: string) => {
      if (!subnetOfHost.has(host) && host !== gw) subnetOfHost.set(host, gw)
    }
    liveLinks.forEach((l) => {
      if (l.type !== 'route') return
      const a = byKey.get(l.from)
      const b = byKey.get(l.to)
      if (a && a.type === 'gateway') setSubnet(l.to, l.from)
      else if (b && b.type === 'gateway') setSubnet(l.from, l.to)
    })
    liveLinks.forEach((l) => {
      if (l.type !== 'reach') return
      if (isGateway.has(l.from)) setSubnet(l.to, l.from)
      if (isGateway.has(l.to)) setSubnet(l.from, l.to)
    })
    const visited = new Set<string>()
    const build = (key: string): TN | null => {
      if (visited.has(key)) return null
      visited.add(key)
      const d = byKey.get(key)
      const label = d ? treeLabel(d) : key
      const tn: TN = { key, name: selfKey && key === selfKey ? `${label} (当前)` : label, detail: '', kind: d ? treeKind(d) : '', children: [] }
      if (d) {
        const parts: string[] = []
        if (d.ip) parts.push(d.ip)
        if (d.mac) parts.push(d.mac)
        if (d.entity) parts.push(`属 ${d.entity}`)
        if (d.iface) parts.push(d.iface)
        tn.detail = parts.join(' · ')
      }
      let next = (adj.get(key) || []).filter((e) => !visited.has(e.to))
      next = next.filter((e) => {
        if (isLocalIface.has(e.to) && key !== entityK) return false
        const own = subnetOfHost.get(e.to)
        return !(own && own !== key && !isLocalIface.has(e.to))
      })
      next.sort((a, b) => (EDGE_PRIO[a.type] ?? 9) - (EDGE_PRIO[b.type] ?? 9))
      for (const e of next) {
        const c = build(e.to)
        if (c) tn.children.push(c)
      }
      return tn
    }
    return [build(keyOf(root))].filter(Boolean) as TN[]
  }, [data, devices])

  // ===== 目录树视图 (tree /F 制表符连线) =====
  interface DLine { key: string; node: TN; prefix: string; isLast: boolean }
  const flattenTree = (nodes: TN[], prefix: string, closed: Set<string>, out: DLine[]): DLine[] => {
    nodes.forEach((n, i) => {
      const isLast = i === nodes.length - 1
      out.push({ key: n.key, node: n, prefix, isLast })
      if (!closed.has(n.key)) flattenTree(n.children, prefix + (isLast ? '    ' : '│   '), closed, out)
    })
    return out
  }
  const dirLines = useMemo(() => flattenTree(tree, '', collapsed, []), [tree, collapsed])
  const toggleCollapse = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key); else next.add(key)
      return next
    })

  return (
    <div>
      <div className="flex-between" style={{ marginBottom: 8 }}>
        <div className="btn-row">
          <button className="btn-glass-soft btn-glass-soft-sm" onClick={rescan} disabled={scanning} title={scanning ? '扫描进行中(约 10~30 秒)' : '强制重新扫描(忽略缓存)'}>
            {scanning ? '扫描中…' : '重新扫描'}
          </button>
          <button className={`btn-glass-soft btn-glass-soft-sm ${view === 'graph' ? 'btn-active' : ''}`} onClick={() => setView('graph')}>图</button>
          <button className={`btn-glass-soft btn-glass-soft-sm ${view === 'dir' ? 'btn-active' : ''}`} onClick={() => setView('dir')}>目录树</button>
          <button
            className={`btn-glass-soft btn-glass-soft-sm ${showNoise ? 'btn-active' : ''}`}
            onClick={() => setShowNoise((v) => !v)}
            title="广播/组播/链路本地地址默认隐藏"
          >
            {showNoise ? '噪音: 显示' : '噪音: 隐藏'}
          </button>
          {view === 'graph' && data && (
            <button className="btn-glass-soft btn-glass-soft-sm" onClick={clearFocus} title="缩放回全图并清除高亮">全览</button>
          )}
          {loading && !scanning && <span className="dim" style={{ fontSize: 12 }}>加载中…</span>}
          {data && <span className="dim" style={{ fontSize: 12 }}>{selected?.label ? `视角: ${selected.label} · ` : ''}耗时 {data.elapsed} · {devices.length}{showNoise ? '' : `/${data.devices.length}`} 设备 · {data.links.length} 连接</span>}
        </div>
      </div>

      {error && <div className="banner banner-error">拓扑加载失败: {error}</div>}
      {data && !data.scanned && (
        <div className="banner banner-err small">非 root / 无原始套接字权限：已降级为只读 ARP 表，仅显示与本机通信过的设备。以 root 运行可主动扫描整个网段。</div>
      )}

      {focusStack.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', padding: '0 0 8px', fontSize: 12 }}>
          <button className="btn-glass-soft btn-glass-soft-sm" onClick={() => { setFocusId(''); setFocusStack((s) => s.slice(0, -1)) }}>← 返回上一层</button>
          <button className="btn-glass-soft btn-glass-soft-sm" onClick={clearFocus}>总览</button>
          <span className="dim">焦点：</span>
          {focusStack.map((id, i) => (
            <button key={id + i} type="button" className="btn-glass-soft btn-glass-soft-sm"
              style={{ fontWeight: i === focusStack.length - 1 ? 600 : 400 }}
              onClick={() => setFocusStack((s) => s.slice(0, i + 1))}
              title="回到这一层焦点">{focusTitle(id)}</button>
          ))}
        </div>
      )}

      {!data && loading ? (
        // 首扫骨架: 后端扫描(含 SSH 远程汇聚)可长达 10~30 秒, 不能留白卡
        <div className="card" style={{ height: 460, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10 }}>
          <span className="spinner" />
          <span className="dim" style={{ fontSize: 13 }}>正在扫描网段并汇聚远程主机（含清单 SSH 拉取），首次约需 10~30 秒…</span>
        </div>
      ) : view === 'graph' ? (
        data && (
          <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '6px 10px', borderBottom: '1px solid var(--border-soft)', fontSize: 11 }}>
              {KIND_ORDER.filter((k) => (kindCounts.get(k) || 0) > 0).map((k) => (
                <span key={k} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <span style={{ width: 8, height: 8, borderRadius: 2, background: KIND_META[k].color, display: 'inline-block' }} />
                  {KIND_META[k].label} <span className="dim">{kindCounts.get(k)}</span>
                </span>
              ))}
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <span style={{ width: 10, height: 10, borderRadius: 2, border: '2px solid var(--accent)', background: 'color-mix(in srgb, var(--accent) 9%, var(--surface-solid))', display: 'inline-block' }} />
                当前主机
              </span>
              <span style={{ width: 1, height: 12, background: 'var(--border)' }} />
              {(['route', 'iface', 'uplink', 'reach'] as const).map((t) => (
                <span key={t} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <span style={{ width: 16, height: 0, borderTop: `2px ${EDGE_STYLE[t].dash ? 'dashed' : 'solid'} ${EDGE_STYLE[t].color}`, display: 'inline-block' }} />
                  {EDGE_STYLE[t].label}
                </span>
              ))}
              <span className="dim" style={{ marginLeft: 'auto', whiteSpace: 'nowrap' }}>单击高亮 2 跳 · 双击聚焦节点 · 滚轮缩放</span>
            </div>
            <div ref={wrapRef} style={{ height: 470, width: '100%' }}>
              <ReactFlow
                nodes={nodes}
                edges={edges}
                onNodesChange={onNodesChange}
                onEdgesChange={onEdgesChange}
                onNodeClick={(_e: any, n: Node) => { if (n.type === 'laneHead') return; setFocusId(focusId === n.id ? '' : n.id) }}
                onNodeDoubleClick={(_e: any, n: Node) => { if (n.type === 'laneHead') return; enterFocus(n.id) }}
                onPaneClick={() => { if (focusId) setFocusId('') }}
                nodeTypes={NODE_TYPES}
                fitView
                minZoom={0.15}
                maxZoom={2.5}
                proOptions={{ hideAttribution: true }}
              >
                <Background gap={18} />
                <Controls showInteractive={false} />
              </ReactFlow>
            </div>
          </div>
        )
      ) : (
        <div className="card topo-dirtree" style={{ maxHeight: '28.75rem', overflow: 'auto', padding: '0.625rem 0.875rem' }}>
          {dirLines.length === 0 && <div className="dim" style={{ padding: 8 }}>{loading ? '扫描中…' : '无可用树结构'}</div>}
          {dirLines.map((l) => {
            const hasKids = l.node.children.length > 0
            const isRoot = l.prefix === ''
            return (
              <div
                key={l.key}
                className="tree-row"
                data-clickable={hasKids || undefined}
                onClick={hasKids ? () => toggleCollapse(l.node.key) : undefined}
                title={l.node.detail || undefined}
              >
                <span className="tree-guide">{isRoot ? '' : `${l.prefix}${l.isLast ? '└── ' : '├── '}`}</span>
                {hasKids && <span className="tree-fold">{collapsed.has(l.node.key) ? '▸' : '▾'}</span>}
                <span className="tree-name" style={{ color: kindColor(l.node.kind) }}>{l.node.name}</span>
                {l.node.detail && <span className="tree-detail">{l.node.detail}</span>}
              </div>
            )
          })}
        </div>
      )}

      {data && (
        <div className="grid grid-2" style={{ marginTop: 12 }}>
          <div className="card">
            <h3 style={{ marginBottom: 8 }}>网段 / 路由</h3>
            <div className="table-wrap">
              <table className="data-table">
                <thead><tr><th>网段</th><th>网关</th><th>接口</th><th>类型</th><th>归属</th></tr></thead>
                <tbody>
                  {data.segments.map((s, i) => (
                    <tr key={i}>
                      <td className="mono">{s.cidr}</td>
                      <td className="mono">{s.gateway || '—'}</td>
                      <td className="mono">{s.iface || '—'}</td>
                      <td>{s.via === 'connected' ? '直连' : s.via === 'remote' ? '远程' : '静态路由'}</td>
                      <td>{s.remoteOf || (s.localIp ? `本机 (${s.localIp})` : '—')}</td>
                    </tr>
                  ))}
                  {data.segments.length === 0 && <tr><td colSpan={5} style={{ textAlign: 'center', color: 'var(--text-dim)' }}>未发现网段</td></tr>}
                </tbody>
              </table>
            </div>
          </div>

          <div className="card">
            <h3 style={{ marginBottom: 8 }}>发现的设备</h3>
            <div className="table-wrap">
              <table className="data-table">
                <thead><tr><th>IP</th><th>MAC</th><th>名称</th><th>类型</th><th>来源</th><th>状态</th></tr></thead>
                <tbody>
                  {devices.map((d, i) => (
                    <tr key={i}>
                      <td className="mono">{d.type === 'entity' ? '—' : d.ip || `lldp:${d.hostname}`}</td>
                      <td className="mono small">{d.mac || '—'}</td>
                      <td>{d.hostname || d.alias || '—'}{d.inInventory && <span className="badge badge-info" style={{ fontSize:'0.625rem', marginLeft: 6 }}>清单</span>}</td>
                      <td>{d.type === 'gateway' ? '网关' : d.type === 'switch' ? '交换机' : d.type === 'entity' ? '主机实体' : '主机'}</td>
                      <td>{d.source}</td>
                      <td><span className={`status-dot ${d.online ? 'online' : 'offline'}`} /></td>
                    </tr>
                  ))}
                  {devices.length === 0 && <tr><td colSpan={6} style={{ textAlign: 'center', color: 'var(--text-dim)' }}>{loading ? '扫描中…' : '未发现设备'}</td></tr>}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default function TopologyPanel() {
  return (
    <ReactFlowProvider>
      <TopoInner />
    </ReactFlowProvider>
  )
}

function kindColor(kind: string) {
  switch (kind) {
    case 'entity': return '#8f7ce0'
    case 'self': return '#7c9cff'
    case 'gateway': return '#e6b450'
    case 'switch': return '#e879f9'
    case 'nic': return '#59b8e8'
    case 'offline': return '#8a8f98'
    default: return '#5ac466'
  }
}
