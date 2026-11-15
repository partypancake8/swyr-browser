// The name of a tab whose page was unloaded before it finished loading and before it reported a title: made from
// what is already known (the address), so the row reads as a site and a path instead of a raw URL. Nothing is
// requested for it: asking the server a second time could use up a one-time link (an emailed sign-in or
// confirmation link) that the tab itself was still loading.

const MAX_PART = 40

function tidy(part: string): string {
  let text = part
  try {
    text = decodeURIComponent(part)
  } catch {
    /* not percent-encoded text: shown as it is */
  }
  text = text.replace(/[-_+]+/g, ' ').replace(/\.(html?|php|aspx?|jsp)$/i, '').replace(/\s+/g, ' ').trim()
  return text.length > MAX_PART ? text.slice(0, MAX_PART - 1).trimEnd() + '…' : text
}

/** "example.com / docs / getting started" for https://www.example.com/docs/getting-started?x=1; null for a URL with no host */
export function placeholderTitle(url: string): string | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (!/^https?:$/.test(u.protocol) || !u.host) return null
  const parts = u.pathname.split('/').map(tidy).filter(Boolean)
  // the site and the end of the path say the most; long paths keep their last two parts
  const shown = parts.length > 3 ? ['…', ...parts.slice(-2)] : parts
  return [u.host.replace(/^www\./i, ''), ...shown].join(' / ')
}
