import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { writeFile, readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Placeholder, PlaceholderField } from './render.js'

const run = promisify(execFile)

interface Word {
  text: string
  xMin: number
  yMin: number
  xMax: number
  yMax: number
}
interface Raster {
  w: number
  h: number
  data: Buffer // RGB, row-major
  scale: number // px per point
}

/**
 * Automatic certificate field mapping.
 *
 * Canva (and most) certificate PDFs keep their placeholder words as real text
 * ("NAME", "Certificate ID:", "Course Code:"). We read the text layer with
 * poppler (pdftotext -bbox) to find those markers, sample the design's own
 * colour from a raster (pdftoppm), and build placeholders automatically — so an
 * admin never has to place fields by hand. Returns null when nothing usable is
 * found (e.g. an image template with no text), so the caller can fall back.
 */
export async function detectPlaceholders(pdfBytes: Buffer): Promise<Placeholder[] | null> {
  let dir = ''
  try {
    dir = await mkdtemp(join(tmpdir(), 'cert-detect-'))
    const pdfPath = join(dir, 'in.pdf')
    await writeFile(pdfPath, pdfBytes)

    const bboxPath = join(dir, 'bbox.html')
    await run('pdftotext', ['-bbox', '-f', '1', '-l', '1', pdfPath, bboxPath], { timeout: 20000 })
    const xml = await readFile(bboxPath, 'utf8')
    const pageM = /<page width="([\d.]+)" height="([\d.]+)">/.exec(xml)
    if (!pageM) return null
    const W = parseFloat(pageM[1]!)
    const H = parseFloat(pageM[2]!)

    const words: Word[] = []
    const re = /<word xMin="([\d.-]+)" yMin="([\d.-]+)" xMax="([\d.-]+)" yMax="([\d.-]+)">([^<]*)<\/word>/g
    let m: RegExpExecArray | null
    while ((m = re.exec(xml))) {
      const text = decodeEntities(m[5]!)
      words.push({ xMin: +m[1]!, yMin: +m[2]!, xMax: +m[3]!, yMax: +m[4]!, text })
    }
    // Drop the halftone/background spam (full-width or very long repeated strings).
    const real = words.filter((w) => w.xMax - w.xMin < W * 0.55 && w.text.length < 40 && w.text.trim())
    if (!real.length) return null

    const raster = await rasterise(pdfPath, dir, W)
    const fonts = await run('pdffonts', [pdfPath], { timeout: 20000 }).then((r) => r.stdout).catch(() => '')
    const hasMontserrat = /Montserrat/i.test(fonts)

    const placeholders: Placeholder[] = []

    const name = findName(real, W)
    if (name) placeholders.push(buildName(name, W, H, raster, hasMontserrat))

    let footerTop = H
    const footerHits: [PlaceholderField, LabeledHit][] = []
    for (const [field, label] of [
      ['certificate_id', ['certificate', 'id']],
      ['course_code', ['course', 'code']],
      ['program_date', ['programme', 'date']],
      ['issue_date', ['issued']],
    ] as [PlaceholderField, string[]][]) {
      const hit = findLabeledValue(real, label)
      if (hit) {
        footerHits.push([field, hit])
        footerTop = Math.min(footerTop, hit.centreY - hit.height)
      }
    }
    // One shared text height for every footer value, so Certificate ID and Course
    // Code (and the dates) are drawn at the same size in the same template font.
    const footerHeights = footerHits.map(([, h]) => h.height).sort((a, b) => a - b)
    const footerH = footerHeights.length ? footerHeights[Math.floor(footerHeights.length / 2)]! : 0
    for (const [field, hit] of footerHits) {
      placeholders.push(buildFooter(field, hit, W, H, raster, hasMontserrat, footerH))
    }

    // The body paragraph (editable per course): the contiguous block of lines
    // between the name and the footer. A box lets generation cover the baked
    // paragraph and draw custom text in its place.
    const body = findBody(real, name, footerTop, W, H)
    if (body) placeholders.push(buildBody(body, W, H, raster, hasMontserrat))

    return placeholders.length ? placeholders : null
  } catch (err) {
    // The poppler tools (pdftotext/pdftoppm) aren't installed in this environment.
    // Surface that distinctly so the caller can report it, instead of looking like
    // a template with no text layer.
    if (err && typeof err === 'object' && (err as { code?: string }).code === 'ENOENT') {
      throw new Error('POPPLER_MISSING')
    }
    return null
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

// --- detection helpers -----------------------------------------------------

const NAME_MARKERS = new Set(['NAME', 'FULLNAME', 'YOURNAME', 'PARTICIPANTNAME', 'STUDENTNAME'])

function findName(words: Word[], W: number): Word | null {
  const candidates = words.filter((w) => {
    const t = w.text.replace(/[[\]{}<>()]/g, '').replace(/\s+/g, '').toUpperCase()
    return NAME_MARKERS.has(t) || t === 'NAME'
  })
  if (!candidates.length) return null
  // The participant name is the most prominent marker: largest glyph height.
  return candidates.sort((a, b) => b.yMax - b.yMin - (a.yMax - a.yMin))[0]!
}

interface LabeledHit {
  valueXMin: number
  centreY: number
  height: number
  hasValue: boolean
  valueXMax: number
}

/** Find a "<label>: <value>" row (e.g. "Certificate ID: EDU..."); returns where the value sits. */
function findLabeledValue(words: Word[], label: string[]): LabeledHit | null {
  for (let i = 0; i < words.length; i++) {
    const first = words[i]!
    if (!first.text.toLowerCase().startsWith(label[0]!)) continue
    // The remaining label words must follow on roughly the same line.
    const lineY = (first.yMin + first.yMax) / 2
    const sameLine = words.filter((w) => Math.abs((w.yMin + w.yMax) / 2 - lineY) < (first.yMax - first.yMin) * 0.7)
    let labelEnd = first.xMax
    let ok = true
    for (let k = 1; k < label.length; k++) {
      const next = sameLine.find((w) => w.xMin >= labelEnd - 1 && w.text.toLowerCase().startsWith(label[k]!))
      if (!next) {
        ok = false
        break
      }
      labelEnd = Math.max(labelEnd, next.xMax)
    }
    if (!ok) continue
    const height = first.yMax - first.yMin
    // The value is the run of word(s) immediately to the right of the label.
    // Stop at the first big horizontal gap so stray background text (e.g. the
    // halftone "FSF0101" dots scattered across the page) is never swallowed.
    const right = sameLine.filter((w) => w.xMin > labelEnd + 0.5).sort((a, b) => a.xMin - b.xMin)
    const value: Word[] = []
    let cursor = labelEnd
    for (const w of right) {
      const gap = w.xMin - cursor
      if (value.length === 0 ? gap > height * 2.5 : gap > height * 1.0) break
      value.push(w)
      cursor = w.xMax
    }
    if (value.length) {
      return { valueXMin: value[0]!.xMin, centreY: lineY, height, hasValue: true, valueXMax: value[value.length - 1]!.xMax }
    }
    return { valueXMin: labelEnd + height * 0.4, centreY: lineY, height, hasValue: false, valueXMax: labelEnd + height * 0.4 }
  }
  return null
}

// pdftotext word boxes span the font's ascender→descender (its em height), NOT
// the cap height. Measured for Montserrat: box height = 1.219 × font size. So the
// font size is box height / 1.219 — dividing by a cap-height ratio (0.72) drew
// every field ~1.7× too big. MAP_VERSION marks mappings made with this fix so
// older (inflated) ones are re-mapped automatically.
export const MAP_VERSION = 2
function em(hasMontserrat: boolean): number {
  return hasMontserrat ? 1.219 : 1.16
}

function buildName(w: Word, W: number, H: number, raster: Raster, hasMontserrat: boolean): Placeholder {
  const capH = w.yMax - w.yMin
  const colour = sampleInk(raster, w.xMin, w.yMin, w.xMax, w.yMax)
  const bg = sampleBg(raster, (w.xMin + w.xMax) / 2, (w.yMin + w.yMax) / 2, capH)
  return {
    field: 'name',
    v: MAP_VERSION,
    xPct: w.xMin / W,
    yPct: (w.yMin + w.yMax) / 2 / H,
    sizePct: capH / em(hasMontserrat) / H,
    align: 'left',
    color: colour,
    bold: true,
    font: hasMontserrat ? 'montserrat' : 'helvetica',
    fit: true,
    cover: true,
    coverColor: bg,
    coverPad: 0,
    coverH: (capH * 1.25) / H,
    coverW: (w.xMax - w.xMin) / W,
  }
}

function buildFooter(field: PlaceholderField, hit: LabeledHit, W: number, H: number, raster: Raster, hasMontserrat: boolean, sharedH?: number): Placeholder {
  const colour = hit.hasValue
    ? sampleInk(raster, hit.valueXMin, hit.centreY - hit.height / 2, hit.valueXMax, hit.centreY + hit.height / 2)
    : '#f2f2f2'
  const bg = sampleBg(raster, (hit.valueXMin + hit.valueXMax) / 2, hit.centreY, hit.height)
  const h = sharedH && sharedH > 0 ? sharedH : hit.height
  return {
    field,
    v: MAP_VERSION,
    xPct: hit.valueXMin / W,
    yPct: hit.centreY / H,
    sizePct: h / em(hasMontserrat) / H,
    align: 'left',
    color: colour,
    bold: false,
    // Match the template's own typeface (its label uses it), so the value isn't
    // drawn in a different font from the baked "Certificate ID:" / "Course Code:".
    font: hasMontserrat ? 'montserrat' : 'helvetica',
    fit: false,
    cover: hit.hasValue,
    coverColor: bg,
    coverPad: 0,
    coverH: (hit.height * 1.35) / H,
    coverW: hit.hasValue ? (hit.valueXMax - hit.valueXMin) / W : 0,
  }
}

interface BodyBox {
  xMin: number
  yMin: number
  xMax: number
  yMax: number
  medH: number
}

/** The body paragraph: the first contiguous block of text lines below the name. */
function findBody(words: Word[], name: Word | null, footerTop: number, W: number, H: number): BodyBox | null {
  const nameBottom = name ? name.yMax : H * 0.42
  const nameH = name ? name.yMax - name.yMin : H * 0.1
  const cand = words
    .filter((w) => {
      const cy = (w.yMin + w.yMax) / 2
      return w.yMin > nameBottom + 2 && cy < footerTop - 4 && w.xMin > W * 0.14 && w.yMax - w.yMin < nameH * 0.55
    })
    .sort((a, b) => a.yMin - b.yMin)
  if (cand.length < 4) return null

  // Group words into lines by their vertical centre.
  const lines: Word[][] = []
  for (const w of cand) {
    const last = lines[lines.length - 1]
    const cy = (w.yMin + w.yMax) / 2
    if (last && Math.abs(cy - (last[0]!.yMin + last[0]!.yMax) / 2) < (w.yMax - w.yMin) * 0.8) last.push(w)
    else lines.push([w])
  }
  const heights = cand.map((w) => w.yMax - w.yMin).sort((a, b) => a - b)
  const medH = heights[Math.floor(heights.length / 2)]!

  // Keep consecutive lines until a big vertical gap (which separates the
  // paragraph from the signature / QR block below it).
  const block: Word[][] = [lines[0]!]
  for (let i = 1; i < lines.length; i++) {
    const prevBottom = Math.max(...block[block.length - 1]!.map((w) => w.yMax))
    const thisTop = Math.min(...lines[i]!.map((w) => w.yMin))
    if (thisTop - prevBottom < medH * 2.0) block.push(lines[i]!)
    else break
  }
  const flat = block.flat()
  if (flat.length < 4) return null
  return {
    xMin: Math.min(...flat.map((w) => w.xMin)),
    yMin: Math.min(...flat.map((w) => w.yMin)),
    xMax: Math.max(...flat.map((w) => w.xMax)),
    yMax: Math.max(...flat.map((w) => w.yMax)),
    medH,
  }
}

function buildBody(b: BodyBox, W: number, H: number, raster: Raster, hasMontserrat: boolean): Placeholder {
  const colour = sampleInk(raster, b.xMin, b.yMin, b.xMax, b.yMin + b.medH)
  const bg = sampleBg(raster, (b.xMin + b.xMax) / 2, (b.yMin + b.yMax) / 2, b.medH)
  return {
    field: 'description',
    v: MAP_VERSION,
    xPct: b.xMin / W,
    yPct: b.yMin / H,
    sizePct: b.medH / em(hasMontserrat) / H,
    align: 'left',
    color: colour,
    bold: false,
    font: hasMontserrat ? 'montserrat' : 'helvetica',
    fit: false,
    cover: true,
    coverColor: bg,
    coverPad: 0,
    coverH: (b.yMax - b.yMin) / H + (b.medH * 0.9) / H,
    coverW: (b.xMax - b.xMin) / W + 0.015,
    multiline: true,
    boxW: (b.xMax - b.xMin) / W + 0.01,
  }
}

// --- raster + colour sampling ---------------------------------------------

async function rasterise(pdfPath: string, dir: string, W: number): Promise<Raster> {
  const dpi = 100
  const out = join(dir, 'img')
  await run('pdftoppm', ['-r', String(dpi), '-f', '1', '-l', '1', '-singlefile', pdfPath, out], { timeout: 30000 })
  const ppm = await readFile(`${out}.ppm`)
  return parsePPM(ppm, dpi / 72)
}

function parsePPM(buf: Buffer, scale: number): Raster {
  // P6 header: "P6\n<w> <h>\n<max>\n" (tokens separated by whitespace)
  let pos = 0
  const token = () => {
    while (pos < buf.length && /\s/.test(String.fromCharCode(buf[pos]!))) pos++
    let s = ''
    while (pos < buf.length && !/\s/.test(String.fromCharCode(buf[pos]!))) s += String.fromCharCode(buf[pos++]!)
    return s
  }
  const magic = token()
  const w = parseInt(token(), 10)
  const h = parseInt(token(), 10)
  token() // maxval
  pos++ // single whitespace after maxval
  if (magic !== 'P6') throw new Error('bad ppm')
  return { w, h, data: buf.subarray(pos), scale }
}

function pixel(r: Raster, px: number, py: number): [number, number, number] {
  const x = Math.max(0, Math.min(r.w - 1, Math.round(px)))
  const y = Math.max(0, Math.min(r.h - 1, Math.round(py)))
  const i = (y * r.w + x) * 3
  return [r.data[i] ?? 0, r.data[i + 1] ?? 0, r.data[i + 2] ?? 0]
}

/** Colour of the text: scan a grid across the glyph box, take the brightest (the ink). */
function sampleInk(r: Raster, x0Pt: number, y0Pt: number, x1Pt: number, y1Pt: number): string {
  let best: [number, number, number] = [240, 240, 240]
  let bestSum = -1
  const stepsX = 24
  const stepsY = 6
  for (let i = 0; i <= stepsX; i++) {
    for (let j = 0; j <= stepsY; j++) {
      const px = (x0Pt + ((x1Pt - x0Pt) * i) / stepsX) * r.scale
      const py = (y0Pt + ((y1Pt - y0Pt) * j) / stepsY) * r.scale
      const c = pixel(r, px, py)
      const sum = c[0] + c[1] + c[2]
      if (sum > bestSum) {
        bestSum = sum
        best = c
      }
    }
  }
  return toHex(best)
}

/** Background colour around the text (darkest nearby point), used for the cover box. */
function sampleBg(r: Raster, cxPt: number, cyPt: number, hPt: number): string {
  let best: [number, number, number] = [0, 0, 0]
  let bestSum = 256 * 3
  const offsets: [number, number][] = [
    [0, -1.3],
    [0, 1.3],
    [-1.5, 0],
    [1.8, 0],
  ]
  for (const [dx, dy] of offsets) {
    const c = pixel(r, (cxPt + dx * hPt) * r.scale, (cyPt + dy * hPt) * r.scale)
    const sum = c[0] + c[1] + c[2]
    if (sum < bestSum) {
      bestSum = sum
      best = c
    }
  }
  return toHex(best)
}

function toHex(c: [number, number, number]): string {
  return '#' + c.map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('')
}

function decodeEntities(s: string): string {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
}
