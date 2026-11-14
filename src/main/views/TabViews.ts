// One lazily created WebContentsView per loaded tab, with a warm cache of the 8 most recent.
import { WebContentsView, type WebContents } from 'electron'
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

export const WARM_CACHE = 8
/** test runs may shrink the warm cache (SWYR_WARM_TABS) to stay under a machine's renderer process limit */
const WARM_LIMIT = process.env.SWYR_TEST === '1' && Number(process.env.SWYR_WARM_TABS) > 0 ? Math.floor(Number(process.env.SWYR_WARM_TABS)) : WARM_CACHE
export const TAB_RADIUS = 10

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

  constructor(private readonly w: SwyrWindow) {}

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
    void view.webContents.loadURL(item.url || 'swyr://newtab').catch(() => undefined)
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
    this.touch(item.id)
    return view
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
      if (disposition !== 'background-tab' && /^https?:/i.test(url) && previewSource(item())) {
        void core.commands.run('preview.open', { url, fromItemId: id }, this.w)
        return { action: 'deny' }
      }
      void core.commands.run('tab.new', { url, background: disposition === 'background-tab' }, this.w)
      return { action: 'deny' }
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

  /** unload a tab's view; evicted: the warm cache unloads it (the tab stays open) */
  destroy(id: string, evicted = false): void {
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
    this.mru = this.mru.filter((x) => x !== id)
    this.w.media.forget(id)
    extensionsService()?.tabRemoved(v.webContents) // round 2c
    if (!v.webContents.isDestroyed()) v.webContents.close()
    this.w.core.scheduleBroadcast()
  }

  /** close every view without touching the (already destroyed) window */
  releaseAll(): void {
    for (const [, v] of this.views) {
      extensionsService()?.tabRemoved(v.webContents) // round 2c
      if (!v.webContents.isDestroyed()) v.webContents.close()
    }
    this.views.clear()
    this.runtime.clear()
    this.settled.clear()
    this.mru = []
    this.attached = []
  }

  destroyAll(): void {
    for (const id of [...this.views.keys()]) this.destroy(id)
  }
}
