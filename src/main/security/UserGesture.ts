// User activation as the main process sees it: the last time a person clicked, tapped or typed into a page. Chromium's
// own popup blocker and external protocol prompt live in Chrome's UI layer, which swyr does not have, so window.open
// and links to other apps (mailto:) check here that a person just acted in the page, the way Chrome does.
import type { WebContents } from 'electron'

/** how long one click or key press lets a page open one window or app link (Chromium's transient activation) */
export const GESTURE_MS = 5000

const last = new WeakMap<WebContents, number>()
const watched = new WeakSet<WebContents>()

const ACTIVATING = new Set(['mouseDown', 'mouseUp', 'keyDown', 'rawKeyDown', 'char', 'touchStart', 'touchEnd', 'gestureTap'])

/** start recording user input in a web contents (idempotent) */
export function watchGestures(wc: WebContents): void {
  if (watched.has(wc)) return
  watched.add(wc)
  wc.on('input-event', (_e, input) => {
    if (ACTIVATING.has(input.type)) last.set(wc, Date.now())
  })
}

/** whether a person acted in the page within GESTURE_MS; consume uses the activation up (one popup per click) */
export function hasGesture(wc: WebContents, consume = false): boolean {
  const at = last.get(wc)
  const ok = at !== undefined && Date.now() - at <= GESTURE_MS
  if (ok && consume) last.delete(wc)
  return ok
}
