// OpsCore 品牌标记: Pulse O — 圆环 + 心电脉冲。
// 外层容器 .brand-dot 提供圆角渐变底，这里只画白色线条。
export function BrandMark() {
  return (
    <svg viewBox="0 0 64 64" width="100%" height="100%" fill="none" aria-hidden="true">
      <circle cx="32" cy="32" r="17" stroke="#fff" strokeWidth="3.2" />
      <path d="M11 34h10l4-9 6 17 4-8h18" stroke="#fff" strokeWidth="4.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}
