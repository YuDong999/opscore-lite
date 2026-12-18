# K8s 资源拓扑 · 关系模型

> 资源拓扑（容器管理 → 资源拓扑）只画**对象之间的直接引用关系**：每条边都必须能在某个对象的 spec / metadata / label 里找到确定依据。
> 资源自身的数值属性（requests/limits、副本数以外的计量、age、事件等）不进图，只作为节点上的文字。

## 分层（从左到右）

```
入口(网关) → 服务 → 端点 → 工作负载 → Pod → 配置 → PVC → PV → StorageClass → 节点 → 策略 → 标签(焦点视图)
```

| 层 | 节点 kind | 来源对象 |
|---|---|---|
| 入口 | `ingress` / `ingressclass` | Ingress、IngressClass |
| 服务 | `service` | Service |
| 端点 | `endpointslice` | EndpointSlice |
| 工作负载 | `deployment` `replicaset` `statefulset` `daemonset` `job` `cronjob` | 对应控制器 |
| Pod | `pod` | Pod |
| 配置 | `configmap` `secret` `serviceaccount` | 三类配置对象（只保留被引用的） |
| 存储 | `pvc` `pv` `storageclass` | PVC → PV → StorageClass |
| 节点 | `node` | Node |
| 策略 | `hpa` `netpol` | HPA、NetworkPolicy |
| 标签（仅焦点视图） | `label` | 虚拟节点：`key=value` |

## 关系总表

| 类别 | 边 | 源 → 目标 | 依据字段 | edge kind |
|---|---|---|---|---|
| 归属链 | 控制器归属 | Deployment → ReplicaSet → Pod；StatefulSet / DaemonSet → Pod；CronJob → Job → Pod | `metadata.ownerReferences` | `owns` |
| 流量入口 | 网关路由 | Ingress → Service（逐条 `rules[].http.paths[].backend.service.name`，含 `defaultBackend`） | Ingress spec | `route` |
| 流量入口 | 网关类型 | Ingress → IngressClass | `spec.ingressClassName` | `route` |
| 流量入口 | Service 选中 Pod | Service → Pod | `spec.selector` 匹配 Pod labels | `selector` |
| 流量入口 | 服务端点 | Service → EndpointSlice → Pod | EndpointSlice 的 `kubernetes.io/service-name` 标签、`endpoints[].targetRef` | `endpoint` |
| 配置注入 | 环境变量 / 挂载卷 / 投影卷 | Pod → ConfigMap、Pod → Secret | `volumes[].configMap|secret`、`projected.sources[]`、`envFrom`、`env.valueFrom.*KeyRef`、`imagePullSecrets` | `config` |
| 配置注入 | 身份 | Pod → ServiceAccount | `spec.serviceAccountName` | `config` |
| 配置注入 | 模板声明 | Deployment / StatefulSet / DaemonSet / Job / CronJob / ReplicaSet → ConfigMap / Secret / ServiceAccount | `spec.template.spec`（CronJob 为 `jobTemplate.spec.template`）同上的引用 | `config` |
| 存储 | 卷挂载 | Pod → PVC（边 label = volume 名） | `volumes[].persistentVolumeClaim.claimName` | `mount` |
| 存储 | 模板声明 | StatefulSet → PVC | `volumeClaimTemplates`（PVC 名 `<vct>-<sts>-<ordinal>`） | `mount` |
| 存储 | PVC → PV | PVC → PV | `spec.volumeName` | `bind` |
| 存储 | 存储类 | PV → StorageClass；PVC → StorageClass（延迟绑定） | `spec.storageClassName` | `bind` |
| 调度 | 所在节点 | Pod → Node | `spec.nodeName` | `bind` |
| 扩缩容 | 扩缩目标 | HPA → Deployment / StatefulSet / ReplicaSet | `spec.scaleTargetRef` | `scale` |
| 网络策略 | 命中 Pod | NetworkPolicy → Pod | `spec.podSelector` | `policy` |
| 标签 | 标签归属 | 资源 → 标签虚拟节点（焦点视图） | `metadata.labels` / `spec.selector` | `label` |

## 不进拓扑的属性

- `metadata.namespace`：不是“对象→对象”的关系，仅作节点文字显示。
- `resources.requests` / `limits`、`status` 中的数值、age、event：文字属性，不画边。
- `annotations`、`managedFields`、UID、resourceVersion 等记账字段。
- 容器镜像：文字摘要（node `sub`），不做 Image 节点。

## 焦点视图（双击钻取）

- 双击任意节点 → 只保留该节点 + 一跳邻居 + 它们之间的边，重新分层；
- 焦点节点的 `metadata.labels` 和 `spec.selector` 会生成“标签”虚拟节点；双击标签节点 → 所有带该标签（labels 或 selector 命中）的资源；
- 面包屑记录钻取路径，`返回上一层` / `总览` 回退；点击节点卡片上的标签 chip 同样进入标签焦点视图。

## 之后可补的关系（当前未做）

- RBAC：RoleBinding / ClusterRoleBinding → ServiceAccount / Role / ClusterRole
- PodDisruptionBudget → Pod、PriorityClass、PV → Node（nodeAffinity）
- Gateway API（Gateway / HTTPRoute）

## 实现位置

- 后端：`internal/kubernetes/topology.go`（`Manager.Topology`）
- 前端：`web/src/modules/containers/k8s/TopologyPanel.tsx`

## 目标锁定（稳定标识）

- 锁定的是一个「逻辑目标」的标签选择器，例如 `app=nginx-test`。不是某个 Pod 实例。
- 标识：clusterID（按集群存 localStorage）+ 标签 key/value；集群内唯一，跨 namespace 定位时自动切到「全部命名空间」。
- 不随 Pod 重建、滚动更新、调度到其他节点变化：不使用 Pod 名 / Node 名 / UID / ReplicaSet hash。
- 焦点视图里点「锁定此目标」→ 顶部出现「已锁定 ... 定位 / 解除」；刷新页面后点「定位」直接回到该标签的焦点视图。
- 节点没有标签时退化为 node id 锁定（仅对不会重建的对象有意义）。
- 选取标签优先级：`app.kubernetes.io/name` → `app` → `app.kubernetes.io/instance` → `k8s-app` → `app.kubernetes.io/component`，再取 selector/labels 的第一个。

### 证书锁定\n
- 证书管理（K8s 证书体检）里的锁定标识 = 集群 + 证书相对路径（如 `apiserver.crt` / `etcd/server.crt`），不依赖 master 主机、IP 或 certDir 前缀（kubeadm /etc/kubernetes/pki 与 binary /etc/kubernetes/ssl 都可）。
- 每行有「锁定」按钮（存 localStorage `k8s-cert-lock:v1:<cluster>`）；锁定行高亮，顶部显示「已锁定 N 份」+「只看锁定」过滤；刷新后仍保留。
