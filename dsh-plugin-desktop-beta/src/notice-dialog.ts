import type { WebContents } from 'electron'

export interface NoticeOptions {
  /** Headline, the same place the harness puts its own sentence. */
  title: string
  /** Optional sentence under the headline. */
  body?: string
  /** Button captions, the first being the primary one. Defaults to a single 确定. */
  buttons?: string[]
  /** Button that Escape and the close cross choose. Defaults to the last one. */
  cancelId?: number
}

/** Build the in-page script for one dialog. The harness draws its notices as a card inside the
 *  window; a native message box would land in the middle of the desktop with the system font and
 *  the system button order, which is why every TripBuddy notice uses this surface instead. */
function script(options: NoticeOptions): string {
  return `(() => {
  const options = ${JSON.stringify(options)}
  const previous = document.getElementById('tripbuddy-notice')
  if (previous) previous.remove()
  if (!document.body) return Promise.resolve(-1)
  const dark = window.matchMedia('(prefers-color-scheme: dark)').matches
  const buttons = options.buttons && options.buttons.length > 0 ? options.buttons : ['确定']
  const cancelId = typeof options.cancelId === 'number' ? options.cancelId : buttons.length - 1
  const surface = dark ? '#242629' : '#ffffff'
  const ink = dark ? '#f4f5f6' : '#111827'
  const muted = dark ? '#b9bec5' : '#4b5563'
  const faint = dark ? '#a1a6ad' : '#6b7280'

  const overlay = document.createElement('div')
  overlay.id = 'tripbuddy-notice'
  overlay.setAttribute('role', 'dialog')
  overlay.setAttribute('aria-modal', 'true')
  overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(15,23,42,0.28)'

  const card = document.createElement('div')
  card.style.cssText = [
    'box-sizing:border-box', 'width:471px', 'max-width:100%', 'padding:22px 22px 18px',
    'border-radius:18px', 'font-family:inherit', 'box-shadow:0 24px 64px rgba(15,23,42,0.28)',
    'background:' + surface, 'color:' + ink,
  ].join(';')

  const head = document.createElement('div')
  head.style.cssText = 'display:flex;align-items:flex-start;gap:12px'
  const title = document.createElement('div')
  title.textContent = options.title
  title.style.cssText = 'flex:1;font-size:16px;font-weight:600;line-height:1.4'
  const cross = document.createElement('button')
  cross.type = 'button'
  cross.setAttribute('aria-label', '关闭')
  cross.textContent = '✕'
  cross.style.cssText = 'flex:none;width:26px;height:26px;margin:-2px -4px 0 0;border:0;border-radius:8px;background:transparent;cursor:pointer;font-size:13px;line-height:1;color:' + faint
  head.appendChild(title)
  head.appendChild(cross)
  card.appendChild(head)

  if (options.body) {
    const body = document.createElement('div')
    body.textContent = options.body
    body.style.cssText = 'margin-top:12px;font-size:14px;line-height:1.6;white-space:pre-wrap;color:' + muted
    card.appendChild(body)
  }

  const footer = document.createElement('div')
  footer.style.cssText = 'margin-top:20px;display:flex;flex-direction:column;gap:6px'
  card.appendChild(footer)

  let finish
  const done = new Promise(resolve => { finish = resolve })
  const close = index => {
    document.removeEventListener('keydown', onKey, true)
    overlay.remove()
    finish(index)
  }
  const onKey = event => {
    if (event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); close(cancelId) }
    else if (event.key === 'Enter') { event.stopPropagation(); event.preventDefault(); close(0) }
  }

  buttons.forEach((label, index) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    const primary = index === 0
    button.style.cssText = [
      'width:100%', 'height:44px', 'border-radius:12px', 'font-family:inherit', 'font-size:15px',
      'cursor:pointer', primary ? 'border:0;font-weight:500' : 'border:0;background:transparent',
      primary ? 'background:' + (dark ? '#f4f5f6' : '#111827') : 'color:' + faint,
      primary ? 'color:' + (dark ? '#111827' : '#ffffff') : '',
    ].filter(Boolean).join(';')
    button.addEventListener('click', () => close(index))
    footer.appendChild(button)
  })

  cross.addEventListener('click', () => close(cancelId))
  overlay.addEventListener('mousedown', event => { if (event.target === overlay) close(cancelId) })
  document.addEventListener('keydown', onKey, true)

  overlay.appendChild(card)
  document.body.appendChild(overlay)
  footer.firstElementChild.focus()
  return done
})()`
}

/** Draw one notice in the window and resolve to the chosen button. A missing or closing window
 *  resolves to -1, which callers treat like the cancel button. */
export async function showNotice(contents: WebContents, options: NoticeOptions): Promise<number> {
  try {
    const choice = await contents.executeJavaScript(script(options), false)
    return typeof choice === 'number' ? choice : -1
  } catch {
    return -1
  }
}