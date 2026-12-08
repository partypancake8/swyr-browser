// User activation as the main process sees it: the last time a person clicked or pressed a key in a page. Chromium's
// own popup blocker and external protocol prompt live in Chrome's UI layer, which swyr does not have, so window.open
// and links to other apps (mailto:) check here that a person just acted in the page, the way Chrome does.
//
// One user action is one activation. A click is its mouse-down (the mouse-up belongs to the same click and never
// arms anything by itself); a key press is its key-down (the character that follows belongs to the same press).
// Escape and the bare modifier keys are not activations, as in Chromium.
//
// Electron (45) does not say which frame an input event went to, and does not say which frame asks for a window
// either: 'input-event' carries the event only, and the window.open handler gets the URL, the features and the
// referrer. So an activation is bound to origins instead: it belongs to the frame that has focus once the input has
// landed (webContents.focusedFrame: the frame a click focuses, the frame a key goes to), to that frame's ancestors
// (activation reaches up the frame tree, as in Chromium) and to frames of the same origin. Whoever asks is known by
// the origin of its referrer; a request that hides its referrer is honoured only when the action was in the top
// page or a frame of the top page's origin.
import type { WebContents, WebFrameMain } from 'electron'

/** how long one click or key press lets a page open one window or app link (Chromium's transient activation) */
export const GESTURE_MS = 5000
/** a character this soon after a key-down is the same key press */
const SAME_PRESS_MS = 1000
/** how long a click gets to move focus to the frame it landed in before the focused frame is read */
const FOCUS_SETTLE_MS = 80

interface Activation {
  at: number
  /** origins the action speaks for; null until the focused frame has been read */
  origins: Set<string> | null
  /** whether the action was in the top document or a frame of its origin */
  top: boolean
}

const last = new WeakMap<WebContents, Activation>()
/** when a person last clicked or pressed a key in the page, kept even once used up (see inputAt) */
const lastInput = new WeakMap<WebContents, number>()
const lastKeyDown = new WeakMap<WebContents, number>()
const watched = new WeakSet<WebContents>()

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'NumLock', 'ScrollLock', 'Fn', 'FnLock', 'Hyper', 'Super', 'Symbol', 'SymbolLock', 'OS'])

interface KeyLike {
  type: string
  key?: string
  isAutoRepeat?: boolean
  modifiers?: string[]
}

/** which input events start a new user action: 'pointer', 'key', or null for everything else (pure, for the tests) */
export function startsAction(input: KeyLike, msSinceKeyDown: number): 'pointer' | 'key' | null {
  if (input.type === 'mouseDown' || input.type === 'touchEnd') return 'pointer'
  if (input.type === 'keyDown' || input.type === 'rawKeyDown') {
    if (input.isAutoRepeat || input.modifiers?.includes('isautorepeat')) return null
    if (input.key === 'Escape' || (input.key !== undefined && MODIFIER_KEYS.has(input.key))) return null
    return 'key'
  }
  // text that arrives without a key-down of its own (an input method committing a word); after a key-down it is
  // the same press, whatever that key was (the character of an Escape is no activation either)
  if (input.type === 'char') return msSinceKeyDown > SAME_PRESS_MS ? 'key' : null
  return null
}

export function originOfUrl(url: string | undefined | null): string | null {
  if (!url) return null
  try {
    const o = new URL(url).origin
    return o && o !== 'null' ? o : null
  } catch {
    return null
  }
}

/** the origins the focused frame's activation covers: its own, and those of its ancestors up to the top document */
function readFocus(wc: WebContents, a: Activation): void {
  if (a.origins) return
  const origins = new Set<string>()
  let top = true
  try {
    if (!wc.isDestroyed()) {
      const main = wc.mainFrame
      const mainOrigin = originOfUrl(main.url) ?? main.origin
      origins.add(mainOrigin)
      const focused: WebFrameMain | null = wc.focusedFrame
      for (let f = focused; f && f !== main; f = f.parent) {
        // a sandboxed frame has an opaque origin, and its requests still carry its URL as their referrer
        for (const o of [f.origin, originOfUrl(f.url)]) if (o && o !== 'null') origins.add(o)
        if (f.origin !== main.origin) top = false
      }
    }
  } catch {
    /* a frame that went away mid-read: the activation covers the top document only */
  }
  a.origins = origins
  a.top = top
}

/** start recording user input in a web contents (idempotent) */
export function watchGestures(wc: WebContents): void {
  if (watched.has(wc)) return
  watched.add(wc)
  wc.on('input-event', (_e, input) => {
    const now = Date.now()
    const kind = startsAction(input as KeyLike, now - (lastKeyDown.get(wc) ?? 0))
    if (input.type === 'keyDown' || input.type === 'rawKeyDown') lastKeyDown.set(wc, now)
    if (!kind) return
    lastInput.set(wc, now)
    const a: Activation = { at: now, origins: null, top: true }
    last.set(wc, a)
    // a key goes to the frame that has focus now; a click first moves focus to the frame it landed in
    if (kind === 'key') readFocus(wc, a)
    else setTimeout(() => readFocus(wc, a), FOCUS_SETTLE_MS).unref?.()
  })
}

function live(wc: WebContents): Activation | undefined {
  const a = last.get(wc)
  return a && Date.now() - a.at <= GESTURE_MS ? a : undefined
}

/** when a person last acted in the page, if that action has not been used up or timed out (0 otherwise) */
export function gestureAt(wc: WebContents): number {
  return live(wc)?.at ?? 0
}

/** when a person last clicked or pressed a key in the page (0: never); never used up, never set by the page itself */
export function inputAt(wc: WebContents): number {
  return lastInput.get(wc) ?? 0
}

/**
 * use up the page's user action for one window or app link asked for by the frame at requesterUrl (the referrer of
 * a window.open, the requesting URL of an app link; empty when the page hides it). False, and nothing used up, when
 * there is no action or it was not in a frame that speaks for the one asking.
 */
export function takeGesture(wc: WebContents, requesterUrl: string | undefined | null): boolean {
  const a = live(wc)
  if (!a) return false
  readFocus(wc, a)
  const who = originOfUrl(requesterUrl)
  if (who ? !a.origins?.has(who) : !a.top) return false
  last.delete(wc)
  return true
}
