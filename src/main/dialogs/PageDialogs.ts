// Questions a page asks that Chrome's own UI used to answer: "Leave this page?" (a beforeunload handler that wants
// to keep the page) and "Sign in to this site" (HTTP basic and digest auth, and proxies). Both are drawn by the
// window's overlay as dialogs (DialogOverlay leavePage and httpAuth) and answered with page.leave and auth.respond.
// Without them Electron cancels both on its own: a page with a beforeunload handler silently refused every
// navigation swyr started (typed URLs, Back, Reload), tabs closed without asking, and sites behind a password
// could never be signed in to.
import { app, type WebContents } from 'electron'
import type { DialogOverlay } from '@shared/types'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { classify } from '../security/IpcGuard'
import { newId } from '../util/id'

interface LeavePrompt {
  kind: 'leave'
  id: string
  wc: WebContents
  /** what to do once the person says Leave (the navigation or close that the page held back) */
  proceed: () => void
}

interface AuthPrompt {
  kind: 'auth'
  id: string
  wc: WebContents
  host: string
  realm: string
  proxy: boolean
  callbacks: Array<(username?: string, password?: string) => void>
}

type Prompt = LeavePrompt | AuthPrompt

const queues = new Map<SwyrWindow, Prompt[]>()
/** contents whose next beforeunload is already answered Leave */
const approved = new WeakSet<WebContents>()
/** the navigation or close swyr last started in a contents, to run again after Leave */
const pending = new WeakMap<WebContents, { at: number; run: () => void }>()
/** a link or form the page itself started (renderer navigations do not pass through swyr's commands) */
const lastWillNavigate = new WeakMap<WebContents, { at: number; url: string }>()
const watched = new WeakSet<WebContents>()
let coreRef: Core | null = null

/** how long a page gets to run its beforeunload handlers when its tab closes, before the tab closes anyway */
export const CLOSE_WAIT_MS = 2000

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

function overlayFor(p: Prompt): Omit<DialogOverlay, 'seq'> {
  const itemId = windowOf(p.wc)?.tabs.idOf(p.wc)
  if (p.kind === 'leave') return { kind: 'dialog', dialog: 'leavePage', promptId: p.id, host: hostOf(p.wc.isDestroyed() ? '' : p.wc.getURL()), itemId }
  return { kind: 'dialog', dialog: 'httpAuth', promptId: p.id, host: p.host, realm: p.realm, proxy: p.proxy, itemId }
}

function windowOf(wc: WebContents): SwyrWindow | undefined {
  const s = classify(wc)
  return s && s.role === 'webPage' ? s.w : undefined
}

const showing = (w: SwyrWindow, p: Prompt): boolean => w.overlayState?.kind === 'dialog' && w.overlayState.promptId === p.id

function show(w: SwyrWindow): void {
  const head = queues.get(w)?.[0]
  if (!head || w.closed || showing(w, head)) return
  // the page that asks is brought to the front first, so the question is next to it
  const itemId = w.tabs.idOf(head.wc)
  if (itemId && w.focusedItemId() !== itemId && w.activeItemId !== itemId) w.activate(itemId, { focus: false })
  w.openOverlay(overlayFor(head))
}

function enqueue(w: SwyrWindow, p: Prompt): void {
  const q = queues.get(w) ?? []
  q.push(p)
  queues.set(w, q)
  watch(p.wc)
  if (q.length === 1 && (!w.overlayState || w.overlayState.kind === 'toast')) show(w)
  else if (q.length === 1) w.openOverlay(overlayFor(p))
}

/** answer a prompt: leave (true) or stay (false); for auth, credentials or nothing (cancel) */
function settle(w: SwyrWindow, p: Prompt, answer: { leave?: boolean; username?: string; password?: string }): void {
  const q = queues.get(w) ?? []
  const i = q.indexOf(p)
  if (i < 0) return
  q.splice(i, 1)
  if (!q.length) queues.delete(w)
  const wasShowing = !w.closed && showing(w, p)
  if (wasShowing) w.closeOverlay()
  if (p.kind === 'leave') {
    if (answer.leave && !p.wc.isDestroyed()) {
      approved.add(p.wc)
      try {
        p.proceed()
      } catch {
        /* the tab went away meanwhile */
      }
    } else if (!p.wc.isDestroyed()) {
      // Stay: the tab keeps showing the page, so its URL in the sidebar goes back to that page
      revertItemUrl(w, p.wc)
    }
  } else {
    const ok = typeof answer.username === 'string'
    for (const cb of p.callbacks.splice(0)) {
      try {
        if (ok) cb(answer.username, answer.password ?? '')
        else cb()
      } catch {
        /* the request is gone */
      }
    }
  }
  if (!w.closed && q.length && !w.overlayState) show(w)
}

function revertItemUrl(w: SwyrWindow, wc: WebContents): void {
  const id = w.tabs.idOf(wc)
  const item = id ? w.core.store.state.items.find((i) => i.id === id) : undefined
  const url = wc.getURL()
  if (item && url && /^https?:/i.test(url) && item.url !== url) w.core.store.update(() => (item.url = url))
}

function dropFor(match: (p: Prompt) => boolean): void {
  for (const [w, q] of [...queues]) for (const p of [...q]) if (match(p)) settle(w, p, {})
}

function watch(wc: WebContents): void {
  if (watched.has(wc)) return
  watched.add(wc)
  wc.once('destroyed', () => dropFor((p) => p.wc === wc))
  wc.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return
    // a new navigation in the tab: questions asked before it no longer apply
    dropFor((p) => p.wc === wc)
  })
}

/** run a navigation swyr starts in a tab, remembering it so it can run again if the page asks to stay first */
export function startNavigation(wc: WebContents, run: () => void): void {
  pending.set(wc, { at: Date.now(), run })
  run()
}

/**
 * close a tab's page the way a browser does: its beforeunload handlers run first, and a page that asks to stay
 * gets the Leave dialog. Resolves 'closed' once proceed has run (at once when the page had nothing to say),
 * or 'asking' while the dialog is on screen.
 */
export function closeAsking(wc: WebContents | undefined, proceed: () => unknown): Promise<'closed' | 'asking'> {
  if (!wc || wc.isDestroyed() || wc.isCrashed() || !windowOf(wc) || approved.has(wc)) return Promise.resolve(proceed()).then(() => 'closed' as const)
  return new Promise((resolve) => {
    let done = false
    const finish = (how: 'closed' | 'asking'): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      wc.off('destroyed', onDestroyed)
      if (how === 'closed') void Promise.resolve(proceed()).then(() => resolve(how), () => resolve(how))
      else resolve(how)
    }
    const onDestroyed = (): void => finish('closed')
    // a page that never answers (hung, busy) does not keep its tab open
    const timer = setTimeout(() => finish(asking(wc) ? 'asking' : 'closed'), CLOSE_WAIT_MS)
    pending.set(wc, {
      at: Date.now(),
      run: () => {
        if (done) proceed()
        else finish('closed')
      }
    })
    wc.once('destroyed', onDestroyed)
    // the prompt, when the page holds the close back, comes through will-prevent-unload below
    onAsk.set(wc, () => finish('asking'))
    wc.close({ waitForBeforeUnload: true })
  })
}

const onAsk = new WeakMap<WebContents, () => void>()

function asking(wc: WebContents): boolean {
  for (const q of queues.values()) if (q.some((p) => p.wc === wc && p.kind === 'leave')) return true
  return false
}

function onWillPreventUnload(e: Electron.Event, wc: WebContents): void {
  if (approved.has(wc)) {
    approved.delete(wc)
    e.preventDefault()
    return
  }
  const w = windowOf(wc)
  const now = Date.now()
  const swyrStarted = pending.get(wc)
  const fromPage = lastWillNavigate.get(wc)
  let proceed: (() => void) | null = null
  if (swyrStarted && now - swyrStarted.at < 10000) proceed = swyrStarted.run
  else if (fromPage && now - fromPage.at < 10000) proceed = () => void wc.loadURL(fromPage.url).catch(() => undefined)
  // nobody to ask (a Mini Window, a preview, a page closing with its window) or nothing to run again: let it go
  if (!w || w.closed || !proceed) {
    e.preventDefault()
    return
  }
  pending.delete(wc)
  const existing = queues.get(w)?.find((p): p is LeavePrompt => p.kind === 'leave' && p.wc === wc)
  if (existing) existing.proceed = proceed
  else enqueue(w, { kind: 'leave', id: newId('leave'), wc, proceed })
  onAsk.get(wc)?.()
  onAsk.delete(wc)
}

/** the overlay closed: a dismissed question answers Stay or Cancel; one hidden behind another overlay comes back */
export function onDialogOverlayClosed(w: SwyrWindow, closed: { kind: string; promptId?: string } | null): void {
  const q = queues.get(w)
  if (!q?.length) return
  const p = closed?.kind === 'dialog' ? q.find((x) => x.id === closed.promptId) : undefined
  if (p) return settle(w, p, {})
  setImmediate(() => {
    if (!w.closed && !w.overlayState) show(w)
  })
}

/** a window closed: what it was still asking is answered no */
export function forgetDialogs(w: SwyrWindow): void {
  dropFor((p) => queues.get(w)?.includes(p) ?? false)
  queues.delete(w)
}

export function respondLeave(w: SwyrWindow | undefined, promptId: string | undefined, leave: boolean): boolean {
  const p = w && queues.get(w)?.find((x) => x.kind === 'leave' && (!promptId || x.id === promptId))
  if (!w || !p) return false
  settle(w, p, { leave })
  return true
}

export function respondAuth(w: SwyrWindow | undefined, promptId: string | undefined, creds: { username: string; password: string } | null): boolean {
  const p = w && queues.get(w)?.find((x) => x.kind === 'auth' && (!promptId || x.id === promptId))
  if (!w || !p) return false
  settle(w, p, creds ? { username: creds.username, password: creds.password } : {})
  return true
}

export function installPageDialogs(core: Core): void {
  if (coreRef) return
  coreRef = core
  const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
  core.commands.register('page.leave', ({ w }, p) => respondLeave(w, str(p.promptId), p.leave === true))
  core.commands.register('auth.respond', ({ w }, p) => {
    const username = str(p.username)
    const creds = p.cancel === true || username === undefined ? null : { username: username.slice(0, 1024), password: (str(p.password) ?? '').slice(0, 1024) }
    return respondAuth(w, str(p.promptId), creds)
  })
  app.on('web-contents-created', (_e, wc) => {
    wc.on('will-prevent-unload', (e) => onWillPreventUnload(e, wc))
    wc.on('will-navigate', (e) => {
      if (e.isMainFrame) lastWillNavigate.set(wc, { at: Date.now(), url: e.url })
    })
  })
  app.on('login', (event, wc, details, authInfo, callback) => {
    const w = wc && !wc.isDestroyed() ? windowOf(wc) : undefined
    // requests with no tab behind them (service workers, Mini Windows, previews) are cancelled as before
    if (!wc || !w || w.closed) return
    event.preventDefault()
    const host = authInfo.port && !/:\d+$/.test(authInfo.host) ? `${authInfo.host}:${authInfo.port}` : authInfo.host
    const realm = String(authInfo.realm ?? '').slice(0, 200)
    const proxy = authInfo.isProxy === true
    const same = queues.get(w)?.find((p): p is AuthPrompt => p.kind === 'auth' && p.wc === wc && p.host === host && p.realm === realm && p.proxy === proxy)
    if (same) {
      same.callbacks.push(callback)
      return
    }
    void details
    enqueue(w, { kind: 'auth', id: newId('auth'), wc, host, realm, proxy, callbacks: [callback] })
  })
}
