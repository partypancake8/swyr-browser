// One lazily created WebContentsView per loaded tab, with a warm cache of the 8 most recent; background tabs are
// unloaded after a while out of sight or under memory pressure, and come back with their history when selected.
import { app, WebContentsView, type NavigationEntry, type WebContents } from 'electron'
import type { Item, Rect, TabRuntime } from '@shared/types'
import { preloadPath } from './ShellView'
import { profileSession } from '../profiles/Profiles'
import { isInternalUrl } from '../protocol/Protocol'
import { extensionsService } from '../extensions/Extensions'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { leavesSite, previewSource } from '../commands/preview'
import { isErrorPageUrl, showErrorPage } from '../errorpage/ErrorPage'
import { securePrefs } from '../security/Hardening'
import { appQuitting } from '../util/QuitGuard'
import { webContentMayOpen } from '../security/urlPolicy'
import { fetchTitle } from './lazyTitle'
import { hasGesture } from '../security/UserGesture'
import { popupContents, popupTab } from '../commands/popups'

export const WARM_CACHE = 8
/** test runs may shrink the warm cache (SWYR_WARM_TABS) to stay under a machine's renderer process limit */
const WARM_LIMIT = process.env.SWYR_TEST === '1' && Number(process.env.SWYR_WARM_TABS) > 0 ? Math.floor(Number(process.env.SWYR_WARM_TABS)) : WARM_CACHE
export const TAB_RADIUS = 10

const positive = (v: string | undefined): number | undefined => (Number(v) > 0 ? Number(v) : undefined)
const TEST = process.env.SWYR_TEST === '1'
/**
 * a background tab is unloaded after this long out of sight (SWYR_TAB_UNLOAD_MINUTES, default 30; test runs may set
 * SWYR_TAB_UNLOAD_MS), and background tabs are unloaded oldest first while the app uses more than UNLOAD_RSS_MB
 */
export const UNLOAD_AFTER_MS = (TEST ? positive(process.env.SWYR_TAB_UNLOAD_MS) : undefined) ?? (positive(process.env.SWYR_TAB_UNLOAD_MINUTES) ?? 30) * 60000
export const UNLOAD_RSS_MB = (TEST ? positive(process.env.SWYR_TAB_UNLOAD_RSS_MB) : undefined) ?? 4096
const UNLOAD_TICK_MS = Math.min(60000, Math.max(250, Math.round(UNLOAD_AFTER_MS / 4)))

/** whether the page holds something a reload would lose: edited form fields, a focused editor, an onbeforeunload handler */
const UNSAVED_WORK = `(() => {
  try {
    if (typeof window.onbeforeunload === 'function') return true
    const a = document.activeElement
    if (a && (a.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName))) return true
    for (const e of document.querySelectorAll('input, textarea, select')) {
      if (e.tagName === 'SELECT') { if ([...e.options].some((o) => o.selected !== o.defaultSelected)) return true }
      else if (e.type === 'checkbox' || e.type === 'radio') { if (e.checked !== e.defaultChecked) return true }
      else if (e.type !== 'hidden' && e.value !== e.defaultValue) return true
    }
    return false
  } catch (err) {
    return true
  }
})()`

interface SavedHistory {
  entries: NavigationEntry[]
  index: number
}

export class TabViews {
  readonly views = new Map<string, WebContentsView>()
  readonly runtime = new Map<string, TabRuntime>()
  /** loaded ids, most recent first */
  mru: string[] = []
  private attached: string[] = []
  /** the tab last reported to the extensions host as selected (the focused pane of a split) */
  private selected: string | null = null
  /** recent automatic reloads per tab after a renderer crash */
  private readonly revived = new Map<string, number[]>()
  /** tabs whose first page load has finished (or failed); the warm cache unloads these first */
  private readonly settled = new Set<string>()
  /** when each loaded tab left the screen (tabs on screen have no entry) */
  private readonly hiddenSince = new Map<string, number>()
  /** navigation history (with scroll positions and form state) of tabs whose view was unloaded, restored on load */
  private readonly saved = new Map<string, SavedHistory>()
  private readonly unloading = new Set<string>()
  private readonly unloadTimer: NodeJS.Timeout

  constructor(private readonly w: SwyrWindow) {
    this.unloadTimer = setInterval(() => this.unloadIdle(), UNLOAD_TICK_MS)
    this.unloadTimer.unref()
  }

  get(id: string | null | undefined): WebContentsView | undefined {
    return id ? this.views.get(id) : undefined
  }

  idOf(wc: WebContents): string | undefined {
    for (const [id, v] of this.views) if (v.webContents === wc) return id
    return undefined
  }

  /** visible tab ids in z-order */
  visible(): string[] {
    return [...this.attached]
  }

  ensure(item: Item): WebContentsView {
    const existing = this.views.get(item.id)
    if (existing) {
      this.touch(item.id)
      return existing
    }
    const core = this.w.core
    const profile = core.store.state.profiles.find((p) => p.id === item.profileId) ?? core.store.state.profiles[0]
    const view = new WebContentsView({
      webPreferences: securePrefs({
        session: profileSession(profile),
        preload: preloadPath('page'),
        scrollBounce: true
      })
    })
    view.setBackgroundColor('#ffffff')
    view.setBorderRadius(TAB_RADIUS)
    this.views.set(item.id, view)
    this.runtime.set(item.id, { loading: true, canGoBack: false, canGoForward: false, zoom: 0 })
    this.wire(item.id, view)
    extensionsService()?.tabAdded(view.webContents, this.w.win) // round 2c
    this.load(item, view.webContents)
    if (!this.attached.includes(item.id)) this.hiddenSince.set(item.id, Date.now())
    this.touch(item.id)
    return view
  }

  /**
   * take over a live view (from Preview or a Mini Window) as the view of `item`;
   * the previous owner must have removed its listeners already
   */
  adopt(item: Item, view: WebContentsView): WebContentsView {
    const existing = this.views.get(item.id)
    if (existing) return existing
    view.setBorderRadius(TAB_RADIUS)
    this.views.set(item.id, view)
    const wc = view.webContents
    this.runtime.set(item.id, {
      loading: wc.isLoading(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      zoom: wc.getZoomLevel()
    })
    this.wire(item.id, view)
    // a view that already finished loading elsewhere sends no further load events
    if (!wc.isLoading()) this.settled.add(item.id)
    if (!this.attached.includes(item.id)) this.hiddenSince.set(item.id, Date.now())
    this.touch(item.id)
    return view
  }

  /** an unloaded tab comes back with its history, scroll position and form state; any other tab loads its URL */
  private load(item: Item, wc: WebContents): void {
    const url = item.url || 'swyr://newtab'
    const saved = this.saved.get(item.id)
    this.saved.delete(item.id)
    if (saved && saved.entries[saved.index]?.url === url) {
      wc.navigationHistory.restore({ entries: saved.entries, index: saved.index }).catch(() => {
        // a restore that failed on its own falls back to the tab's URL; one aborted because the tab was sent
        // somewhere else meanwhile (tab.navigate right after selecting it) must not take the tab back
        const now = this.w.core.store.state.items.find((i) => i.id === item.id)
        if (!wc.isDestroyed() && now?.url === url) void wc.loadURL(url).catch(() => undefined)
      })
      return
    }
    void wc.loadURL(url).catch(() => undefined)
  }

  private saveHistory(id: string): void {
    const wc = this.views.get(id)?.webContents
    if (!wc || wc.isDestroyed() || wc.isCrashed()) return
    try {
      const entries = wc.navigationHistory.getAllEntries()
      const index = wc.navigationHistory.getActiveIndex()
      if (entries.length && index >= 0 && index < entries.length) this.saved.set(id, { entries, index })
    } catch {
      /* the tab reloads its URL instead */
    }
  }

  /**
   * whether a loaded background tab may be unloaded: never the tab on screen, a pane of any split, a tab playing
   * media or in picture-in-picture, a pinned tab or favorite, swyr's own pages, or a page that is still loading
   */
  private mayUnload(id: string): boolean {
    const v = this.views.get(id)
    if (!v || v.webContents.isDestroyed() || this.attached.includes(id) || this.unloading.has(id)) return false
    if (id === this.w.activeItemId || this.protectedIds().has(id) || this.w.media.pip.has(id)) return false
    const s = this.w.core.store.state
    const item = s.items.find((i) => i.id === id)
    if (!item || item.section !== 'today') return false
    if (s.items.some((i) => i.panes?.itemIds.includes(id))) return false
    const wc = v.webContents
    if (wc.isLoading() || isInternalUrl(wc.getURL()) || isInternalUrl(item.url || '')) return false
    return true
  }

  /** unload tabs out of sight for UNLOAD_AFTER_MS, and the oldest one while the app is over UNLOAD_RSS_MB */
  private unloadIdle(): void {
    if (this.w.closed || appQuitting()) return
    const now = Date.now()
    const candidates = [...this.hiddenSince.entries()]
      .filter(([id]) => this.mayUnload(id))
      .sort((a, b) => a[1] - b[1])
      .map(([id]) => id)
    if (!candidates.length) return
    const idle = candidates.filter((id) => now - (this.hiddenSince.get(id) ?? now) >= UNLOAD_AFTER_MS)
    for (const id of idle) void this.unload(id)
    const rest = candidates.filter((id) => !idle.includes(id))
    if (rest.length) {
      const mb = app.getAppMetrics().reduce((a, m) => a + m.memory.workingSetSize, 0) / 1024
      if (mb > UNLOAD_RSS_MB) void this.unload(rest[0])
    }
  }

  /**
   * unload a background tab: its view goes, its sidebar row, title, favicon, URL and history stay, and it loads
   * again in place when it is selected. A page with unsaved work, or whose beforeunload handler objects, stays.
   */
  async unload(id: string): Promise<boolean> {
    const v = this.views.get(id)
    if (!v || !this.mayUnload(id)) return false
    const wc = v.webContents
    this.unloading.add(id)
    try {
      const unsaved = await Promise.race([
        wc.executeJavaScript(UNSAVED_WORK).catch(() => true),
        new Promise((r) => setTimeout(() => r(true), 2000))
      ])
      this.unloading.delete(id)
      if (unsaved !== false || this.views.get(id) !== v || !this.mayUnload(id)) {
        // try again after another full period out of sight
        if (this.hiddenSince.has(id)) this.hiddenSince.set(id, Date.now())
        return false
      }
      this.unloading.add(id)
      this.saveHistory(id)
      const closed = await new Promise<boolean>((resolve) => {
        const done = (ok: boolean): void => {
          clearTimeout(timer)
          wc.off('will-prevent-unload', veto)
          resolve(ok)
        }
        // not calling preventDefault keeps the page: its beforeunload handler asked to stay
        const veto = (): void => done(false)
        wc.once('will-prevent-unload', veto)
        wc.once('destroyed', () => done(true))
        const timer = setTimeout(() => done(wc.isDestroyed()), 3000)
        wc.close({ waitForBeforeUnload: true })
      })
      if (!closed) {
        this.saved.delete(id)
        if (this.hiddenSince.has(id)) this.hiddenSince.set(id, Date.now())
      }
      return closed
    } finally {
      this.unloading.delete(id)
    }
  }

  /**
   * bookkeeping for a view whose contents closed on their own: its view and runtime go (the item stays);
   * reloadIfShown: an unloaded tab that was selected while it was closing loads again in place
   */
  private forget(id: string, v: WebContentsView, reloadIfShown: boolean): void {
    if (this.views.get(id) !== v) return
    const wasAttached = this.attached.includes(id)
    if (wasAttached) {
      if (!this.w.win.isDestroyed()) this.w.win.contentView.removeChildView(v)
      this.attached = this.attached.filter((x) => x !== id)
    }
    this.views.delete(id)
    this.runtime.delete(id)
    this.revived.delete(id)
    this.settled.delete(id)
    this.hiddenSince.delete(id)
    this.mru = this.mru.filter((x) => x !== id)
    this.w.media.forget(id)
    try {
      extensionsService()?.tabRemoved(v.webContents)
    } catch {
      /* the extensions host already let go of it */
    }
    // selected again while it was closing: it loads again in place
    if (wasAttached && reloadIfShown) {
      const item = this.w.core.store.state.items.find((i) => i.id === id)
      if (item) this.ensure(item)
      this.w.layout()
    }
    this.w.core.scheduleBroadcast()
  }

  /** ids that must stay loaded besides the attached ones (panes being shown, playing media) */
  private protectedIds(): Set<string> {
    const out = new Set<string>()
    const s = this.w.core.store.state
    const active = s.items.find((i) => i.id === this.w.activeItemId)
    if (active?.panes) for (const id of active.panes.itemIds) out.add(id)
    for (const id of this.views.keys()) if (this.w.media.protects(id)) out.add(id)
    return out
  }

  private touch(id: string): void {
    this.mru = [id, ...this.mru.filter((x) => x !== id)]
    this.trim(id)
  }

  /**
   * unload the least recent tabs past the warm limit. A tab still on its first load is unloaded only when the hard
   * cap (WARM_CACHE) leaves no other choice, so tabs opened in a quick burst get to finish loading and keep their
   * titles; one that is unloaded anyway gets its title read from the page (see destroy).
   */
  private trim(current?: string): void {
    const keep = this.protectedIds()
    if (current) keep.add(current)
    while (this.mru.length > WARM_LIMIT) {
      const candidates = [...this.mru].reverse().filter((x) => !this.attached.includes(x) && !keep.has(x))
      const victim = candidates.find((x) => this.settled.has(x)) ?? (this.mru.length > WARM_CACHE ? candidates[0] : undefined)
      if (!victim) break
      this.destroy(victim, true)
    }
  }

  private settle(id: string): void {
    if (this.settled.has(id) || !this.views.has(id)) return
    this.settled.add(id)
    this.trim(this.w.activeItemId ?? undefined)
  }

  private wire(id: string, view: WebContentsView): void {
    const wc = view.webContents
    const core = this.w.core
    // contents that went away while the view is still this tab's: the dead view leaves at once. An unloaded tab
    // stays (and loads again in place if it was selected meanwhile); a popup closed by script takes its tab along;
    // a page closed after its beforeunload ran leaves the closing to whoever asked (PageDialogs.closeAsking)
    wc.once('destroyed', () => {
      if (appQuitting() || this.w.closed || this.views.get(id) !== view) return
      const unloaded = this.unloading.has(id)
      this.forget(id, view, unloaded)
      if (!unloaded && popupContents.has(wc)) {
        setImmediate(() => {
          if (this.w.closed || this.w.win.isDestroyed() || appQuitting()) return
          if (core.store.state.items.some((i) => i.id === id)) void core.commands.run('tab.close', { id, force: true }, this.w).catch(() => undefined)
        })
      }
    })
    const item = (): Item | undefined => core.store.state.items.find((i) => i.id === id)
    const rt = (): TabRuntime | undefined => this.runtime.get(id)
    const syncNav = (): void => {
      const r = rt()
      if (!r || wc.isDestroyed()) return
      r.canGoBack = wc.navigationHistory.canGoBack()
      r.canGoForward = wc.navigationHistory.canGoForward()
      r.loading = wc.isLoading()
      core.scheduleBroadcast()
    }
    const setUrl = (url: string): void => {
      // round 3c: the error page keeps the URL that failed as the tab's URL
      if (isErrorPageUrl(url)) return syncNav()
      const it = item()
      if (it && it.url !== url) {
        it.url = url
        core.store.changed()
      }
      syncNav()
    }
    wc.on('did-start-loading', syncNav)
    wc.on('did-stop-loading', () => {
      syncNav()
      core.emitIdle()
      setTimeout(() => this.settle(id), 0)
    })
    wc.on('did-navigate', (_e, url) => setUrl(url))
    wc.on('did-navigate-in-page', (_e, url, isMainFrame) => {
      if (isMainFrame) setUrl(url)
    })
    wc.on('page-title-updated', (_e, title) => {
      const it = item()
      if (it && title && it.title !== title) {
        it.title = title
        core.store.changed()
      }
      if (title) setTimeout(() => this.settle(id), 0)
    })
    wc.on('page-favicon-updated', (_e, favicons) => {
      const it = item()
      const icon = favicons.find((f) => /^(https?|data):/.test(f)) ?? null
      if (it && icon && it.favicon !== icon) {
        it.favicon = icon
        core.store.changed()
      }
    })
    wc.on('will-navigate', (e) => {
      // web pages may not navigate a tab into the privileged swyr:// pages
      if (isInternalUrl(e.url) && !isInternalUrl(wc.getURL())) e.preventDefault()
      // pinned tabs and favorites keep their site: links that leave it open in Preview
      else if (e.isMainFrame && previewSource(item()) && leavesSite(wc.getURL(), e.url)) {
        e.preventDefault()
        void core.commands.run('preview.open', { url: e.url, fromItemId: id }, this.w)
      }
    })
    wc.setWindowOpenHandler(({ url, disposition }) => {
      // web pages open web pages only: never swyr:// pages, local files or script URLs
      if (!webContentMayOpen(url, wc.getURL())) return { action: 'deny' }
      // the popup blocker: a page opens a tab only right after a click or key press in it, one per gesture
      if (!hasGesture(wc, true)) {
        this.w.toast('Pop-up blocked')
        return { action: 'deny' }
      }
      if (disposition !== 'background-tab' && /^https?:/i.test(url) && previewSource(item())) {
        void core.commands.run('preview.open', { url, fromItemId: id }, this.w)
        return { action: 'deny' }
      }
      if (disposition === 'background-tab') {
        void core.commands.run('tab.new', { url, background: true }, this.w)
        return { action: 'deny' }
      }
      // a foreground tab on the contents Chromium made, so the opener keeps its handle to the popup
      return popupTab(core, this.w, id, url)
    })
    this.w.media.wire(id, wc)
    // clicking into a pane of the active split focuses that pane
    wc.on('focus', () => this.w.onTabFocus(id))
    wc.on('before-input-event', (e, input) => core.shortcuts.handleInput(e, input, this.w))
    wc.on('context-menu', (_e, params) => core.contextMenus.page(this.w, id, params))
    wc.on('found-in-page', (_e, result) => this.w.onFindResult(id, result.activeMatchOrdinal, result.matches))
    wc.on('zoom-changed', () => {
      const r = rt()
      if (r) r.zoom = wc.getZoomLevel()
    })
    wc.on('render-process-gone', (_e, details) => {
      const r = rt()
      if (r) r.loading = false
      core.scheduleBroadcast()
      // a tab on screen reloads at once; a hidden one reloads when it is shown again (see show)
      if (details.reason !== 'clean-exit' && this.attached.includes(id)) setTimeout(() => this.reviveIfCrashed(id), 50)
    })
    // round 3c: a failed main-frame load shows swyr://error in the tab
    wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      showErrorPage(wc, code, desc, url, isMainFrame)
    })
  }

  /** reload a tab whose renderer process died (crash, out of memory, killed) */
  private reviveIfCrashed(id: string): void {
    const wc = this.views.get(id)?.webContents
    if (!wc || wc.isDestroyed() || !wc.isCrashed() || appQuitting()) return
    // a page that keeps crashing is left alone after a few quick attempts
    const now = Date.now()
    const recent = (this.revived.get(id) ?? []).filter((t) => now - t < 30000)
    if (recent.length >= 3) return
    this.revived.set(id, [...recent, now])
    // load the item's URL rather than reload: a crash during a navigation leaves the old entry committed
    const url = this.w.core.store.state.items.find((i) => i.id === id)?.url || wc.getURL() || 'swyr://newtab'
    void wc.loadURL(url).catch(() => undefined)
  }

  /** attach the given ids at the given rects, detach every other tab view */
  show(ids: string[], rects: Rect[]): void {
    const content = this.w.win.contentView
    const hidden: string[] = []
    for (const id of this.attached) {
      if (!ids.includes(id)) {
        const v = this.views.get(id)
        if (v) content.removeChildView(v)
        hidden.push(id)
        this.hiddenSince.set(id, Date.now())
      }
    }
    const shown = ids.filter((id) => !this.attached.includes(id) && this.views.has(id))
    const next: string[] = []
    ids.forEach((id, i) => {
      const v = this.views.get(id)
      if (!v) return
      if (!this.attached.includes(id)) {
        content.addChildView(v)
        this.reviveIfCrashed(id)
      }
      v.setBounds(rects[i])
      this.hiddenSince.delete(id)
      next.push(id)
    })
    this.attached = next
    // round 2c: tell the extensions host which tab has focus (the focused pane when a split is shown)
    const focused = this.w.focusedItemId()
    const selected = focused && next.includes(focused) ? focused : (next[0] ?? null)
    if (selected && selected !== this.selected) {
      this.selected = selected
      const v = this.views.get(selected)
      if (v) extensionsService()?.tabSelected(v.webContents)
    }
    if (hidden.length || shown.length) this.w.media.onVisibility(hidden, shown)
  }

  /**
   * close a tab's view; evicted: the warm cache unloads it and the tab stays open, so it keeps its history (it
   * comes back with it when selected) and, if its first page never finished, the title read from that page
   */
  destroy(id: string, evicted = false): void {
    if (evicted) this.saveHistory(id)
    else this.saved.delete(id)
    const v = this.views.get(id)
    if (!v) return
    if (this.attached.includes(id)) {
      if (!this.w.win.isDestroyed()) this.w.win.contentView.removeChildView(v)
      this.attached = this.attached.filter((x) => x !== id)
    }
    // unloaded before its first page finished: read the title from the page so the row does not fall back to the URL
    const item = this.w.core.store.state.items.find((i) => i.id === id)
    if (evicted && !this.settled.has(id) && item && !item.title && item.url && !v.webContents.isDestroyed()) {
      const url = item.url
      void fetchTitle(v.webContents.session, url).then((title) => {
        const it = this.w.core.store.state.items.find((i) => i.id === id)
        if (title && it && !it.title && it.url === url && !this.views.has(id)) {
          it.title = title
          this.w.core.store.changed()
        }
      })
    }
    this.views.delete(id)
    this.runtime.delete(id)
    this.revived.delete(id)
    this.settled.delete(id)
    this.hiddenSince.delete(id)
    this.mru = this.mru.filter((x) => x !== id)
    this.w.media.forget(id)
    extensionsService()?.tabRemoved(v.webContents) // round 2c
    if (!v.webContents.isDestroyed()) v.webContents.close()
    this.w.core.scheduleBroadcast()
  }

  /** close every view without touching the (already destroyed) window */
  releaseAll(): void {
    clearInterval(this.unloadTimer)
    for (const [, v] of this.views) {
      extensionsService()?.tabRemoved(v.webContents) // round 2c
      if (!v.webContents.isDestroyed()) v.webContents.close()
    }
    this.views.clear()
    this.runtime.clear()
    this.settled.clear()
    this.hiddenSince.clear()
    this.saved.clear()
    this.mru = []
    this.attached = []
  }

  destroyAll(): void {
    for (const id of [...this.views.keys()]) this.destroy(id)
  }
}
