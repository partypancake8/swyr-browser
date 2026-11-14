// The title of a page that was unloaded before it finished loading: read from the start of the document, so a tab
// pushed out of the warm cache in a burst shows its page title instead of its raw URL until it is visited again.
import type { Session } from 'electron'

const MAX_BYTES = 64 * 1024
const TIMEOUT_MS = 10000

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

export function titleFromHtml(html: string): string | null {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  if (!m) return null
  const text = m[1]
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
      if (e[0] === '#') {
        const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
        return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : all
      }
      return ENTITIES[e.toLowerCase()] ?? all
    })
    .replace(/\s+/g, ' ')
    .trim()
  return text ? text.slice(0, 300) : null
}

function dataUrlText(url: string): string | null {
  const comma = url.indexOf(',')
  if (comma < 0) return null
  const meta = url.slice(5, comma)
  if (!/^text\/html/i.test(meta)) return null
  const body = url.slice(comma + 1, comma + 1 + MAX_BYTES * 3)
  try {
    return /;base64/i.test(meta) ? Buffer.from(decodeURIComponent(body), 'base64').toString('utf8') : decodeURIComponent(body)
  } catch {
    return null
  }
}

/** the <title> of an http(s) or data:text/html page, fetched in the tab's own session; null when there is none */
export async function fetchTitle(ses: Session, url: string): Promise<string | null> {
  if (/^data:/i.test(url)) {
    const html = dataUrlText(url)
    return html ? titleFromHtml(html) : null
  }
  if (!/^https?:/i.test(url)) return null
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  try {
    const res = await ses.fetch(url, { signal: ctrl.signal, headers: { accept: 'text/html' } })
    if (!res.ok || !/html/i.test(res.headers.get('content-type') ?? '') || !res.body) return null
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    while (size < MAX_BYTES) {
      const { done, value } = await reader.read()
      if (done || !value) break
      chunks.push(value)
      size += value.byteLength
      // the title is in the head; stop as soon as it has been read
      if (/<\/title>/i.test(Buffer.from(value).toString('utf8'))) break
    }
    void reader.cancel().catch(() => undefined)
    return titleFromHtml(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}
