// 剪贴板写入。navigator.clipboard 只在安全上下文(HTTPS / localhost)可用；
// 通过局域网 HTTP 访问时需要用 execCommand 兜底。返回值代表是否真的写入成功，
// 调用方据此决定显示成功还是失败提示，避免"提示已复制但剪贴板没变"。

export async function copyText(text: string): Promise<boolean> {
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // 权限被拒或页面失焦时继续走同步兜底
    }
  }
  return copyTextWithSelection(text)
}

function copyTextWithSelection(text: string): boolean {
  const ta = document.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', '')
  ta.style.position = 'fixed'
  ta.style.top = '0'
  ta.style.left = '-9999px'
  ta.style.opacity = '0'
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null
  document.body.appendChild(ta)
  ta.focus()
  ta.select()
  ta.setSelectionRange(0, ta.value.length)
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }
  ta.remove()
  focused?.focus({ preventScroll: true })
  return ok
}
