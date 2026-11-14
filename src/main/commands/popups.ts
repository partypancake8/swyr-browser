// window.open and target=_blank from a page: the new page opens as a swyr tab, but on the web contents Chromium
// made for it, so the opener keeps its handle (window.open returns a window it can postMessage to and close, the
// way sign-in popups work) and the popup can close itself. Before this every such request was turned into a plain
// new tab and window.open returned null.
import { WebContentsView, type WebContents } from 'electron'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { makeItem } from './builtins'
import { preloadPath } from '../views/ShellView'
import { securePrefs } from '../security/Hardening'
import { extensionsService } from '../extensions/Extensions'

/** contents swyr opened as popups: the only pages that may close themselves (window.close) and their tab with them */
export const popupContents = new WeakSet<WebContents>()

/** the window.open answer that opens `url` as a new foreground tab of w, next to the opener's tab */
export function popupTab(core: Core, w: SwyrWindow, openerItemId: string, url: string): Electron.WindowOpenHandlerResponse {
  return {
    action: 'allow',
    // the tab outlives the page that opened it (a closed or unloaded opener tab must not take the popup with it)
    outlivesOpener: true,
    overrideBrowserWindowOptions: { show: false, webPreferences: securePrefs({ preload: preloadPath('page'), scrollBounce: true }) },
    createWindow: (options): WebContents => {
      // Electron passes the contents it made for the popup in the options (missing from its typings)
      const wc = (options as { webContents?: WebContents }).webContents as WebContents
      popupContents.add(wc)
      const view = new WebContentsView({ webContents: wc })
      view.setBackgroundColor('#ffffff')
      if (w.closed) return wc
      const s = core.store.state
      const opener = s.items.find((i) => i.id === openerItemId)
      const space = w.space()
      const item = makeItem(s, {
        url,
        section: 'today',
        profileId: opener?.profileId ?? space.profileId,
        spaceId: w.blank ? space.id : (opener?.section === 'today' && opener.spaceId ? opener.spaceId : space.id),
        title: ''
      })
      if (w.blank) item.blankWindow = w.id
      core.store.update((st) => st.items.push(item))
      w.tabs.adopt(item, view)
      extensionsService()?.tabAdded(wc, w.win)
      if (item.spaceId && item.spaceId !== w.activeSpaceId) w.activeSpaceId = item.spaceId
      w.activate(item.id)
      return wc
    }
  }
}
