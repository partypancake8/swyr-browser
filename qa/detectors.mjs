// The sweep's mechanical detectors, as one function run inside a renderer (it is serialized with toString, so it
// may not reference anything outside itself). Every finding is {kind, selector, sig, text, detail}: selector names
// the element for a reader, sig is the same path without per-item attributes, so one defect repeated on every row
// of a list has one signature.
//
// Kinds:
//  - clipped-text: the element clips vertically (overflow hidden or clip) and either its content is taller than its
//    box, or the font's ink (cap height above, the descenders of g, j, p, q, y below) reaches past the clip edge for
//    the line box the element gives it. The second test catches a single-line title whose line-height is smaller
//    than the font's ascent plus descent.
//  - overflow: text wider than its box when that is not ellipsis truncation by design, or a page that scrolls
//    sideways.
//  - low-contrast: text against its effective background (the element's and its ancestors' background colours
//    composited, the worst stop of a gradient) below WCAG AA: 4.5:1, or 3:1 for large text (24px, or 18.66px bold).
//    Disabled controls and placeholder text are exempt, as in WCAG.
//  - offscreen: an interactive element partly outside the window or a clipping ancestor, with no scroll container
//    that could bring the rest into view, or one that overflows the start side of a scroll container (a centred
//    row wider than its box), where no scrolling reaches.
//  - overlap: two interactive elements in the same row or group (siblings, or children of sibling wrappers) whose
//    boxes intersect.
//  - tiny-target: a clickable element smaller than 20 x 20 px (inline links inside running text, and controls a
//    wrapping label makes bigger, are exempt).
//  - unlabelled-control: a button or link with no visible text and no accessible name (aria-label, aria-labelledby,
//    title, an image alt or an svg title).
//  - misaligned: children of one row (a flex row with align-items center) whose visible content (text line, icon or
//    image) has vertical centres more than 2 px apart.
export const KINDS = ['clipped-text', 'overflow', 'low-contrast', 'offscreen', 'overlap', 'tiny-target', 'unlabelled-control', 'misaligned']

export function detectorSource(rootSelector, excludeSelector, kinds = KINDS) {
  return `(${detect.toString()})(${JSON.stringify(rootSelector ?? null)}, ${JSON.stringify(excludeSelector ?? null)}, ${JSON.stringify(kinds)})`
}

/* global document, getComputedStyle, innerWidth, innerHeight, CSS */
function detect(rootSelector, excludeSelector, kinds) {
  const want = new Set(kinds)
  const roots = rootSelector ? [...document.querySelectorAll(rootSelector)] : [document.body]
  const ctx = document.createElement('canvas').getContext('2d')
  const findings = []
  const seen = new Set()
  const classPart = (e) => (typeof e.className === 'string' && e.className ? '.' + e.className.trim().split(/\s+/).slice(0, 3).join('.') : '')
  const label = (el) => {
    const parts = []
    let e = el
    for (let i = 0; e && e.nodeType === 1 && i < 4; i++, e = e.parentElement) {
      let s = e.tagName.toLowerCase()
      const di = e.getAttribute('data-item') || e.getAttribute('data-testid') || e.getAttribute('aria-label')
      if (di) s += `[${di.slice(0, 24)}]`
      else s += classPart(e)
      parts.unshift(s)
    }
    return parts.join(' > ').slice(0, 220)
  }
  const sigOf = (el) => {
    const parts = []
    let e = el
    for (let i = 0; e && e.nodeType === 1 && i < 4; i++, e = e.parentElement) parts.unshift(e.tagName.toLowerCase() + classPart(e))
    return parts.join('>')
  }
  const push = (kind, el, text, detail) => findings.push({ kind, selector: el ? label(el) : 'document', sig: el ? sigOf(el) : 'document', text: (text || '').slice(0, 60), detail })
  const ownText = (el) =>
    [...el.childNodes]
      .filter((n) => n.nodeType === 3)
      .map((n) => n.textContent)
      .join('')
      .trim()
  const shown = (el) => {
    if (!el.isConnected) return false
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      const cs = getComputedStyle(e)
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false
    }
    return true
  }
  const excluded = (el) => excludeSelector && el.closest(excludeSelector)

  // ---------- colour helpers
  const parseColor = (s) => {
    const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)/.exec(s || '')
    if (!m) return null
    let a = m[4] === undefined ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4])
    return [+m[1], +m[2], +m[3], a]
  }
  const over = (top, under) => {
    const a = top[3]
    return [top[0] * a + under[0] * (1 - a), top[1] * a + under[1] * (1 - a), top[2] * a + under[2] * (1 - a), 1]
  }
  const lum = (c) => {
    const f = (v) => {
      v /= 255
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
    }
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2])
  }
  const ratio = (a, b) => {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p)
    return (x + 0.05) / (y + 0.05)
  }
  // the colours an element's text may sit on: its own and its ancestors' backgrounds composited, one entry per
  // gradient stop; null when an image background makes it unknowable
  const backgrounds = (el) => {
    const layers = []
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      const cs = getComputedStyle(e)
      const img = cs.backgroundImage
      const stops = []
      if (img && img !== 'none') {
        if (/url\(/.test(img)) return null
        for (const m of img.matchAll(/rgba?\([^)]*\)/g)) stops.push(parseColor(m[0]))
      }
      const bg = parseColor(cs.backgroundColor)
      layers.push({ bg: bg && bg[3] > 0 ? bg : null, stops: stops.filter(Boolean) })
      if (bg && bg[3] >= 0.999 && !stops.length) break
    }
    // the page canvas: the root's colour scheme decides it when nothing paints
    const dark = getComputedStyle(document.documentElement).colorScheme.includes('dark') && document.documentElement.classList.contains('dark')
    let under = [[dark ? 28 : 255, dark ? 29 : 255, dark ? 34 : 255, 1]]
    for (const l of layers.reverse()) {
      if (l.bg) under = under.map((u) => over(l.bg, u))
      if (l.stops.length) under = l.stops.flatMap((s) => under.map((u) => over(s, u)))
    }
    return under
  }
  // opacity of the element and its ancestors multiplies into the text colour
  const opacityOf = (el) => {
    let o = 1
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) o *= Number(getComputedStyle(e).opacity)
    return o
  }

  // ---------- text detectors: clipped-text, overflow, low-contrast
  for (const root of roots) {
    for (const el of [root, ...root.querySelectorAll('*')]) {
      if (seen.has(el)) continue
      seen.add(el)
      if (excluded(el)) continue
      if (/^(INPUT|TEXTAREA|SELECT|OPTION|SCRIPT|STYLE|SVG|CANVAS|IFRAME)$/i.test(el.tagName)) continue
      const text = ownText(el)
      if (!text) continue
      const cs = getComputedStyle(el)
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue
      const r = el.getBoundingClientRect()
      // visually hidden text for screen readers (a 1px clipped box) is not on screen
      if (r.width <= 2 || r.height <= 2) continue
      const textNode = [...el.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim())
      const clipsY = cs.overflowY === 'hidden' || cs.overflowY === 'clip'
      const clipsX = cs.overflowX === 'hidden' || cs.overflowX === 'clip'
      const ellipsis = cs.textOverflow === 'ellipsis'
      if (want.has('low-contrast') && shown(el) && !el.closest('[disabled], [aria-disabled="true"]')) {
        const fg = parseColor(cs.color)
        const bgs = backgrounds(el)
        if (fg && bgs) {
          const alpha = fg[3] * opacityOf(el)
          const size = parseFloat(cs.fontSize)
          const large = size >= 24 || (size >= 18.66 && Number(cs.fontWeight) >= 700)
          const need = large ? 3 : 4.5
          const worst = Math.min(...bgs.map((b) => ratio(over([fg[0], fg[1], fg[2], alpha], b), b)))
          if (worst < need) push('low-contrast', el, text, `contrast ${worst.toFixed(2)}:1 below ${need}:1 (text ${cs.color}${alpha < 1 ? ' at ' + alpha.toFixed(2) + ' opacity' : ''}, ${size}px)`)
        }
      }
      if (want.has('clipped-text') && clipsY && el.scrollHeight > el.clientHeight + 1) {
        push('clipped-text', el, text, `content ${el.scrollHeight}px tall in a ${el.clientHeight}px box`)
        continue
      }
      if (want.has('clipped-text') && clipsY && textNode) {
        ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
        const m = ctx.measureText('Hgjpqy')
        const range = document.createRange()
        range.selectNodeContents(textNode)
        const tr = range.getClientRects()[0]
        if (tr) {
          const baseline = tr.top + m.fontBoundingBoxAscent
          const inkTop = baseline - m.actualBoundingBoxAscent
          const inkBottom = baseline + m.actualBoundingBoxDescent
          const clipTop = r.top + parseFloat(cs.borderTopWidth)
          const clipBottom = r.bottom - parseFloat(cs.borderBottomWidth)
          const past = Math.max(inkBottom - clipBottom, clipTop - inkTop)
          if (past > 0.25) {
            push('clipped-text', el, text, `glyphs reach ${past.toFixed(1)}px past the clip edge (font ${cs.fontSize}, line-height ${cs.lineHeight}, box ${Math.round(r.height)}px)`)
            continue
          }
        }
      }
      if (want.has('overflow') && clipsX && !ellipsis && el.scrollWidth > el.clientWidth + 1) {
        push('overflow', el, text, `text ${el.scrollWidth}px wide cut at ${el.clientWidth}px without an ellipsis`)
        continue
      }
      if (want.has('overflow') && !clipsX && cs.display !== 'inline' && /nowrap|pre/.test(cs.whiteSpace) && el.scrollWidth > el.clientWidth + 1) {
        push('overflow', el, text, `text ${el.scrollWidth}px wide spills out of a ${el.clientWidth}px box`)
        continue
      }
      // a fixed-height box (a pill, a button) whose text wrapped onto more lines than it holds
      if (want.has('overflow') && !clipsY && cs.display !== 'inline' && textNode) {
        const range = document.createRange()
        range.selectNodeContents(textNode)
        const tb = range.getBoundingClientRect()
        const spill = Math.max(tb.bottom - r.bottom, r.top - tb.top)
        // a tight line-height lets the font's content area poke out by a few px by design; a whole wrapped line
        // spilling out is the defect
        if (tb.height > 0 && spill > Math.max(2, 0.3 * parseFloat(cs.fontSize))) push('overflow', el, text, `text ${Math.round(tb.height)}px tall spills ${Math.round(spill)}px out of a ${Math.round(r.height)}px tall box`)
      }
    }
  }
  if (want.has('overflow') && !rootSelector) {
    const se = document.scrollingElement
    if (se && getComputedStyle(document.body).overflowX !== 'hidden' && se.scrollWidth > innerWidth + 1) {
      push('overflow', null, '', `page is ${se.scrollWidth}px wide in a ${innerWidth}px viewport`)
    }
  }

  // ---------- control detectors
  const INTERACTIVE = 'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="switch"], [tabindex]:not([tabindex="-1"])'
  const controls = []
  const cseen = new Set()
  for (const root of roots) {
    for (const el of [...(root.matches(INTERACTIVE) ? [root] : []), ...root.querySelectorAll(INTERACTIVE)]) {
      if (cseen.has(el) || excluded(el) || !shown(el)) continue
      cseen.add(el)
      const r = el.getBoundingClientRect()
      if (r.width <= 2 || r.height <= 2) continue
      if (getComputedStyle(el).pointerEvents === 'none') continue
      controls.push({ el, r })
    }
  }
  const nameOf = (el) => {
    const t = (el.innerText || el.value || '').trim()
    if (t) return t
    for (const a of ['aria-label', 'title', 'placeholder', 'alt']) if (el.getAttribute(a)?.trim()) return el.getAttribute(a).trim()
    const by = el.getAttribute('aria-labelledby')
    if (by && by.split(/\s+/).some((id) => document.getElementById(id)?.textContent.trim())) return 'labelled'
    if (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent.trim()) return 'label'
    if (el.closest('label')?.textContent.trim()) return 'label'
    if (el.querySelector('img[alt]:not([alt=""]), svg title, [aria-label]')) return 'inner'
    return ''
  }
  const inlineLink = (el) => {
    if (el.tagName !== 'A') return false
    const cs = getComputedStyle(el)
    if (cs.display !== 'inline') return false
    const p = el.parentElement
    return Boolean(p && [...p.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 1))
  }

  if (want.has('tiny-target')) {
    for (const { el, r } of controls) {
      if (r.width >= 20 && r.height >= 20) continue
      if (inlineLink(el)) continue
      // a wrapping label (or a labelled checkbox row) is the real target
      const lab = el.closest('label')
      if (lab) {
        const lr = lab.getBoundingClientRect()
        if (lr.width >= 20 && lr.height >= 20) continue
      }
      // a text field's target is its whole box, whatever its height; only a field under 20px tall is small
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !/checkbox|radio/.test(el.type) && r.height >= 20) continue
      push('tiny-target', el, nameOf(el), `${Math.round(r.width)}x${Math.round(r.height)} px target`)
    }
  }

  if (want.has('unlabelled-control')) {
    for (const { el } of controls) {
      if (!/^(BUTTON|A)$/.test(el.tagName) && !/button|link|tab|menuitem/.test(el.getAttribute('role') || '')) continue
      if (nameOf(el)) continue
      push('unlabelled-control', el, '', `${el.tagName.toLowerCase()} with no text, aria-label or title`)
    }
  }

  if (want.has('offscreen')) {
    for (const { el, r } of controls) {
      // the window and every clipping ancestor cut the visible part
      let clip = { l: 0, t: 0, r: innerWidth, b: innerHeight }
      let scrollX = false
      let scrollY = false
      // content that overflows a scroll container on its start side (a centred row wider than its box) sits before
      // the scroll origin, where no scrolling reaches
      let beforeOrigin = false
      for (let e = el.parentElement; e && e.nodeType === 1; e = e.parentElement) {
        const cs = getComputedStyle(e)
        const ox = cs.overflowX
        const oy = cs.overflowY
        if (/auto|scroll/.test(ox) && e.scrollWidth > e.clientWidth + 1) scrollX = true
        if (/auto|scroll/.test(oy) && e.scrollHeight > e.clientHeight + 1) scrollY = true
        if (ox !== 'visible' || oy !== 'visible') {
          const er = e.getBoundingClientRect()
          // only a scroll container has a scroll origin; a clipping box that does not scroll is handled below
          if (/auto|scroll/.test(ox) && r.left < er.left + e.clientLeft - e.scrollLeft - 1) beforeOrigin = true
          if (/auto|scroll/.test(oy) && r.top < er.top + e.clientTop - e.scrollTop - 1) beforeOrigin = true
          if (ox !== 'visible') clip = { ...clip, l: Math.max(clip.l, er.left), r: Math.min(clip.r, er.right) }
          if (oy !== 'visible') clip = { ...clip, t: Math.max(clip.t, er.top), b: Math.min(clip.b, er.bottom) }
        }
      }
      const se = document.scrollingElement
      const bodyClips = getComputedStyle(document.body).overflow === 'hidden'
      if (se && !bodyClips && se.scrollHeight > innerHeight + 1) scrollY = true
      if (se && !bodyClips && se.scrollWidth > innerWidth + 1) scrollX = true
      const outX = r.left < clip.l - 1 || r.right > clip.r + 1
      const outY = r.top < clip.t - 1 || r.bottom > clip.b + 1
      const visibleW = Math.min(r.right, clip.r) - Math.max(r.left, clip.l)
      const visibleH = Math.min(r.bottom, clip.b) - Math.max(r.top, clip.t)
      if (beforeOrigin) {
        push('offscreen', el, nameOf(el), `${Math.round(r.width)}x${Math.round(r.height)} control at ${Math.round(r.left)},${Math.round(r.top)} overflows the start of its scroll container, where scrolling cannot reach`)
        continue
      }
      // wholly hidden controls are off-canvas by design (collapsed panels); only a partly shown one is a defect
      if (visibleW <= 0 || visibleH <= 0) continue
      if ((outX && !scrollX) || (outY && !scrollY)) {
        push('offscreen', el, nameOf(el), `${Math.round(r.width)}x${Math.round(r.height)} control at ${Math.round(r.left)},${Math.round(r.top)} cut by the ${outX ? 'side' : 'top or bottom'} of its ${clip.r === innerWidth && clip.b === innerHeight && clip.l === 0 && clip.t === 0 ? 'window' : 'container'} with no scrolling to reach it`)
      }
    }
  }

  if (want.has('overlap')) {
    // group controls by the wrapper their row shares: the nearest ancestor holding more than one control
    const groups = new Map()
    for (const c of controls) {
      const key = c.el.parentElement
      if (!key) continue
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(c)
      const gp = key.parentElement
      if (gp && key.childElementCount === 1) {
        if (!groups.has(gp)) groups.set(gp, [])
        groups.get(gp).push(c)
      }
    }
    const reported = new Set()
    for (const list of groups.values()) {
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i]
          const b = list[j]
          if (a.el === b.el || a.el.contains(b.el) || b.el.contains(a.el)) continue
          const w = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left)
          const h = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top)
          if (w <= 1 || h <= 1) continue
          const key = [a.el, b.el]
          if (reported.has(key[0]) && reported.has(key[1])) continue
          reported.add(a.el)
          reported.add(b.el)
          push('overlap', a.el, nameOf(a.el), `overlaps ${label(b.el)} "${nameOf(b.el).slice(0, 30)}" by ${Math.round(w)}x${Math.round(h)} px`)
        }
      }
    }
  }

  if (want.has('misaligned')) {
    const mseen = new Set()
    const visualBox = (el) => {
      const cs = getComputedStyle(el)
      // a child that lays out its own content (a block of lines, a nested row) is aligned as a box
      if (/flex|grid/.test(cs.display)) return el.getBoundingClientRect()
      const t = [...el.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim())
      if (t) {
        const range = document.createRange()
        range.selectNodeContents(t)
        const rs = range.getClientRects()
        if (rs.length === 1) return rs[0]
        return el.getBoundingClientRect()
      }
      const kids = [...el.children].filter((k) => shown(k))
      if (kids.length === 1 && /^(svg|img)$/i.test(kids[0].tagName)) return kids[0].getBoundingClientRect()
      return el.getBoundingClientRect()
    }
    for (const root of roots) {
      for (const row of [root, ...root.querySelectorAll('*')]) {
        if (mseen.has(row) || excluded(row)) continue
        mseen.add(row)
        const cs = getComputedStyle(row)
        if (!/flex/.test(cs.display) || !/^row/.test(cs.flexDirection) || cs.alignItems !== 'center') continue
        if (!shown(row)) continue
        const kids = [...row.children].filter((k) => {
          if (!shown(k)) return false
          const ks = getComputedStyle(k)
          if (/absolute|fixed/.test(ks.position) || (ks.alignSelf !== 'auto' && ks.alignSelf !== 'center')) return false
          const kr = k.getBoundingClientRect()
          return kr.width > 2 && kr.height > 2
        })
        if (kids.length < 2) continue
        // a wrapped row is several rows
        const tops = kids.map((k) => k.getBoundingClientRect())
        const rowH = row.getBoundingClientRect().height
        if (tops.some((r) => r.height < rowH / 2 && Math.abs(r.top + r.height / 2 - (tops[0].top + tops[0].height / 2)) > rowH / 3)) continue
        // so is one whose children sit on separate lines (no vertical overlap between two of them)
        if (/wrap/.test(cs.flexWrap) && tops.some((a) => tops.some((b) => b.top >= a.bottom - 1))) continue
        const centres = kids.map((k) => {
          const b = visualBox(k)
          return { k, c: b.top + b.height / 2 }
        })
        const lo = centres.reduce((a, b) => (b.c < a.c ? b : a))
        const hi = centres.reduce((a, b) => (b.c > a.c ? b : a))
        if (hi.c - lo.c > 2) {
          push('misaligned', row, (row.innerText || '').trim(), `children of one row are ${(hi.c - lo.c).toFixed(1)}px apart vertically (${label(lo.k).split(' > ').pop()} vs ${label(hi.k).split(' > ').pop()})`)
        }
      }
    }
  }
  return findings
}
