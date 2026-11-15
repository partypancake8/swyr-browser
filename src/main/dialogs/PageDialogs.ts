// Questions a page asks that Chrome's own UI used to answer: "Leave this page?" (a beforeunload handler that wants
// to keep the page) and "Sign in to this site" (HTTP basic and digest auth, and proxies). Both are drawn by the
// window's overlay as dialogs (DialogOverlay leavePage and httpAuth) and answered with page.leave and auth.respond.
// Without them Electron cancels both on its own: a page with a beforeunload handler silently refused every
// navigation swyr started (typed URLs, Back, Reload), tabs closed without asking, and sites behind a password
// could never be signed in to.
//
// Sign-in is asked only for the page a tab is going to (a main-frame navigation): images, scripts, fetches and
// frames that answer 401 just fail, as they would for a page nobody is looking at. The dialog belongs to its tab:
// it waits for a background tab to be selected and never switches tabs. A Cancel is remembered for that tab, site
// and realm until the person navigates the tab again, so a page cannot ask over and over.
import { app, type WebContents } from 'electron'
import type { DialogOverlay } from '@shared/types'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { classify } from '../security/IpcGuard'
import { newId } from '../util/id'
import { gestureAt } from '../security/UserGesture'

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
/**
 * contents where the person answered Leave: the beforeunload of the navigation or close that answer was for is let
 * through, once. The approval ends when that beforeunload has run, when the navigation starts (so its beforeunload
 * is over), or after APPROVAL_MS when Leave led to no navigation at all; it never reaches a later page.
 */
const approved = new WeakMap<WebContents, NodeJS.Timeout>()
const APPROVAL_MS = 3000
/** background pages being closed to free memory (closeUnlessVetoed): a page that objects stays, and nobody is asked */
const quietCloses = new WeakMap<WebContents, () => void>()
/** the main-frame navigation each tab has under way (the only request that may ask to sign in) */
const mainNavigation = new WeakMap<WebContents, string>()
/** sign-ins the person cancelled, per tab: "proxy|host|realm" and when; forgotten when the person navigates the tab */
const cancelledAuth = new WeakMap<WebContents, { at: number; keys: Set<string> }>()
/** a sign-in dialog being taken off screen because its tab is no longer selected (it is not an answer) */
let parking: Prompt | null = null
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

function approve(wc: WebContents): void {
  revoke(wc)
  const timer = setTimeout(() => approved.delete(wc), APPROVAL_MS)
  timer.unref()
  approved.set(wc, timer)
}

function revoke(wc: WebContents): boolean {
  const timer = approved.get(wc)
  if (!timer) return false
  clearTimeout(timer)
  approved.delete(wc)
  return true
}

/** whether the tab of a prompt's page is one the person is looking at (the active tab, or a pane of the active split) */
function selected(w: SwyrWindow, p: Prompt): boolean {
  const itemId = w.tabs.idOf(p.wc)
  return Boolean(itemId) && (w.focusedItemId() === itemId || w.activeItemId === itemId || w.tabs.visible().includes(itemId as string))
}

/** Leave is asked at once (the person just started that navigation or close); a sign-in waits for its tab */
const ready = (w: SwyrWindow, p: Prompt): boolean => p.kind === 'leave' || selected(w, p)

function show(w: SwyrWindow): void {
  const q = queues.get(w)
  if (!q || w.closed || q.some((p) => showing(w, p))) return
  const head = q.find((p) => ready(w, p))
  if (!head) return
  // a page that asks to stay is brought to the front first, so the question is next to it (its close or navigation
  // was started by the person); a sign-in never moves the person to another tab
  const itemId = w.tabs.idOf(head.wc)
  if (head.kind === 'leave' && itemId && !selected(w, head)) w.activate(itemId, { focus: false })
  if (!q.some((p) => showing(w, p))) w.openOverlay(overlayFor(head))
}

function enqueue(w: SwyrWindow, p: Prompt): void {
  const q = queues.get(w) ?? []
  q.push(p)
  queues.set(w, q)
  watch(p.wc)
  if (!ready(w, p) || q.some((x) => showing(w, x))) return
  if (!w.overlayState || w.overlayState.kind === 'toast') show(w)
  else if (!q.some((x) => x !== p && ready(w, x))) w.openOverlay(overlayFor(p))
}

/** the window's selected tab changed: a sign-in waiting for the tab now selected is asked, one for a tab left behind waits */
export function onTabSelected(w: SwyrWindow): void {
  const q = queues.get(w)
  if (!q?.length || w.closed) return
  const left = q.find((p) => p.kind === 'auth' && showing(w, p) && !selected(w, p))
  if (left) {
    parking = left
    try {
      w.closeOverlay(false)
    } finally {
      parking = null
    }
  }
  if (!w.overlayState || w.overlayState.kind === 'toast') show(w)
}

/** answer a prompt: leave (true) or stay (false); for auth, credentials or nothing (cancel) */
function settle(w: SwyrWindow, p: Prompt, answer: { leave?: boolean; username?: string; password?: string; cancelled?: boolean }): void {
  const q = queues.get(w) ?? []
  const i = q.indexOf(p)
  if (i < 0) return
  q.splice(i, 1)
  if (!q.length) queues.delete(w)
  const wasShowing = !w.closed && showing(w, p)
  if (wasShowing) w.closeOverlay()
  if (p.kind === 'leave') {
    if (answer.leave && !p.wc.isDestroyed()) {
      approve(p.wc)
      try {
        p.proceed()
      } catch {
        // the tab went away meanwhile, or nothing was started: the answer is not kept for anything else
        revoke(p.wc)
      }
    } else if (!p.wc.isDestroyed()) {
      // Stay: the tab keeps showing the page, so its URL in the sidebar goes back to that page
      revertItemUrl(w, p.wc)
    }
  } else {
    const ok = typeof answer.username === 'string'
    if (!ok && answer.cancelled && !p.wc.isDestroyed()) {
      const c = cancelledAuth.get(p.wc) ?? { at: 0, keys: new Set<string>() }
      c.at = Date.now()
      c.keys.add(authKey(p.proxy, p.host, p.realm))
      cancelledAuth.set(p.wc, c)
    }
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

const sansHash = (url: string): string => url.split('#')[0]
const authKey = (proxy: boolean, host: string, realm: string): string => `${proxy ? 'proxy' : 'site'}|${host}|${realm}`

/** the person navigated the tab (address field, Back, Reload, a link they clicked): cancelled sign-ins may be asked again */
function personNavigated(wc: WebContents): void {
  cancelledAuth.delete(wc)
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
  quietCloses.delete(wc)
  personNavigated(wc)
  run()
}

/**
 * close a background page to free its memory, only if the page agrees: its beforeunload handlers run (in every
 * frame), and if any of them asks to stay the page stays exactly as it is and nobody is asked. Resolves true once
 * the page is gone, false when it objected or did not answer within waitMs (a page that answers later still stays
 * if it objects).
 */
export function closeUnlessVetoed(wc: WebContents, waitMs = 3000): Promise<boolean> {
  if (wc.isDestroyed()) return Promise.resolve(true)
  return new Promise((resolve) => {
    let done = false
    const finish = (closed: boolean, keepMark = false): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      wc.off('destroyed', onDestroyed)
      // a page still running its handlers keeps the mark, so a late objection is honoured too
      if (!keepMark && quietCloses.get(wc) === veto) quietCloses.delete(wc)
      resolve(closed)
    }
    const veto = (): void => finish(false)
    const onDestroyed = (): void => finish(true)
    const timer = setTimeout(() => finish(wc.isDestroyed(), true), waitMs)
    quietCloses.set(wc, veto)
    wc.once('destroyed', onDestroyed)
    wc.close({ waitForBeforeUnload: true })
  })
}

/**
 * close a tab's page the way a browser does: its beforeunload handlers run first, and a page that asks to stay
 * gets the Leave dialog. Resolves 'closed' once proceed has run (at once when the page had nothing to say),
 * or 'asking' while the dialog is on screen.
 */
export function closeAsking(wc: WebContents | undefined, proceed: () => unknown): Promise<'closed' | 'asking'> {
  // an approval given for this close (Leave) is used up here
  if (!wc || wc.isDestroyed() || wc.isCrashed() || !windowOf(wc) || revoke(wc)) return Promise.resolve(proceed()).then(() => 'closed' as const)
  quietCloses.delete(wc)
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
  // a background page being closed to free memory objects: it stays (not calling preventDefault keeps the page)
  const quiet = quietCloses.get(wc)
  if (quiet) {
    quietCloses.delete(wc)
    quiet()
    return
  }
  // the person already answered Leave for this navigation or close
  if (revoke(wc)) {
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
  // a sign-in taken off screen with its tab keeps waiting; a dismissed question answers Stay or Cancel
  if (p && p === parking) return
  if (p) return settle(w, p, { cancelled: true })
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
  settle(w, p, creds ? { username: creds.username, password: creds.password } : { cancelled: true })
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
      if (!e.isMainFrame) return
      lastWillNavigate.set(wc, { at: Date.now(), url: e.url })
      quietCloses.delete(wc)
      // a link the person clicked since the last Cancel (a page reloading itself is not the person)
      const cancelled = cancelledAuth.get(wc)
      if (cancelled && gestureAt(wc) > cancelled.at) personNavigated(wc)
    })
    // the approval of a Leave is for one navigation: once that navigation starts, its beforeunload is behind it
    wc.on('did-start-navigation', (details) => {
      if (!details.isMainFrame || details.isSameDocument) return
      revoke(wc)
      mainNavigation.set(wc, sansHash(details.url))
    })
    wc.on('did-redirect-navigation', (details) => {
      if (details.isMainFrame) mainNavigation.set(wc, sansHash(details.url))
    })
    const navigationOver = (): void => void mainNavigation.delete(wc)
    wc.on('did-navigate', navigationOver)
    wc.on('did-stop-loading', navigationOver)
  })
  app.on('login', (event, wc, details, authInfo, callback) => {
    const w = wc && !wc.isDestroyed() ? windowOf(wc) : undefined
    // requests with no tab behind them (service workers, Mini Windows, previews) are cancelled as before
    if (!wc || !w || w.closed) return
    // only the page the tab is going to may ask: sub-resources and frames get the server's 401 and no dialog
    const mainFrame = (details as { isMainFrame?: boolean }).isMainFrame
    if (!details.isRequestForNavigation || mainFrame === false || mainNavigation.get(wc) !== sansHash(details.url)) return
    const host = authInfo.port && !/:\d+$/.test(authInfo.host) ? `${authInfo.host}:${authInfo.port}` : authInfo.host
    const realm = String(authInfo.realm ?? '').slice(0, 200)
    const proxy = authInfo.isProxy === true
    // cancelled before for this tab, and the person has not navigated it since: the request fails without asking
    if (cancelledAuth.get(wc)?.keys.has(authKey(proxy, host, realm))) return
    event.preventDefault()
    const same = queues.get(w)?.find((p): p is AuthPrompt => p.kind === 'auth' && p.wc === wc && p.host === host && p.realm === realm && p.proxy === proxy)
    if (same) {
      same.callbacks.push(callback)
      return
    }
    enqueue(w, { kind: 'auth', id: newId('auth'), wc, host, realm, proxy, callbacks: [callback] })
  })
}
