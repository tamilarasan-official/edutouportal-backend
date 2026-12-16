import { degrees, PDFDocument, rgb, StandardFonts, type PDFFont, type PDFPage } from 'pdf-lib'
import fontkit from '@pdf-lib/fontkit'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

// Montserrat (the font used in the Edutou certificate templates) is shipped with the
// build so generated certificates can match the template's typeface, not just Helvetica.
const FONT_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fonts')
const montserratBytes = {
  bold: () => readFileSync(join(FONT_DIR, 'Montserrat-Bold.ttf')),
  regular: () => readFileSync(join(FONT_DIR, 'Montserrat-Regular.ttf')),
}

/**
 * Certificate rendering with pdf-lib.
 *
 * A template is either an image (PNG/JPG) or a PDF. Placeholders are stored as
 * fractions of the page (0..1) so they survive any resolution: xPct/yPct are the
 * top-left origin the admin editor uses, sizePct is the font height as a fraction
 * of the page height. We draw participant text onto the template and return PDF
 * bytes. A revoked certificate is drawn with a translucent "REVOKED" stamp.
 */

export type PlaceholderField = 'name' | 'program' | 'course_code' | 'program_date' | 'certificate_id' | 'issue_date' | 'description'

export interface Placeholder {
  field: PlaceholderField
  xPct: number
  yPct: number
  sizePct: number
  align: 'left' | 'center' | 'right'
  color: string // #rrggbb
  bold: boolean
  /** Typeface. 'montserrat' matches the Edutou template; default 'helvetica'. */
  font?: 'helvetica' | 'montserrat'
  /** Shrink the text to fit the certificate width if it is too long (default true). */
  fit?: boolean
  /** Paint a solid box behind the text first, to hide placeholder text baked into the template. */
  cover?: boolean
  coverColor?: string // #rrggbb, usually the certificate background
  /** Extra cover width as a fraction of the certificate width, to hide a wider baked-in label. */
  coverPad?: number
  /** Cover box height as a fraction of page height. 0/undefined = auto from the text size. */
  coverH?: number
  /**
   * Explicit cover width as a fraction of page width, anchored like the text.
   * Set by automatic mapping to the baked placeholder's own width, so the baked
   * text is hidden in full even when the new value is shorter. 0/undefined = auto
   * (size the box to the new value instead).
   */
  coverW?: number
  /**
   * Multi-line paragraph (the certificate body/description). yPct is the TOP of
   * the text block, the value wraps to boxW, and `**bold**` markup is honoured.
   */
  multiline?: boolean
  /** Auto-mapping version that produced this placeholder. */
  v?: number
  /** Wrap width as a fraction of page width, for a multiline paragraph. */
  boxW?: number
}

export interface CertificateValues {
  name: string
  program: string
  course_code: string
  program_date: string
  certificate_id: string
  issue_date: string
  description: string
}

export interface RenderInput {
  template: { bytes: Buffer; type: 'image' | 'pdf' }
  placeholders: Placeholder[]
  values: CertificateValues
  revoked?: boolean
  /** Scale the participant name size (1 = as mapped from the template). */
  nameScale?: number
}

function hexToRgb(hex: string) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) return rgb(0.1, 0.1, 0.1)
  const n = parseInt(m[1]!, 16)
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255)
}

/** Keep text on one line within the page by shrinking the size if needed. */
function fitSize(font: PDFFont, textStr: string, size: number, maxWidth: number): number {
  let s = size
  while (s > 6 && font.widthOfTextAtSize(textStr, s) > maxWidth) s -= 1
  return s
}

type ParagraphRun = { text: string; bold: boolean }
/** One word; may mix bold and regular pieces with no space between (e.g. "**2026**,"). */
type ParagraphTok = ParagraphRun[]

/**
 * Wrap `**bold**`-marked text into lines for a given width and font size. Text
 * between a pair of `**` is bold; explicit newlines force a break. Pieces that
 * touch across a `**` (no whitespace between) stay one word, so punctuation
 * right after bold text gets no stray space and never wraps on its own.
 */
function wrapParagraph(text: string, maxWidth: number, size: number, regular: PDFFont, bold: PDFFont): ParagraphTok[][] {
  const space = regular.widthOfTextAtSize(' ', size)
  const wordW = (w: ParagraphTok) => w.reduce((t, r) => t + (r.bold ? bold : regular).widthOfTextAtSize(r.text, size), 0)
  const lines: ParagraphTok[][] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const words: ParagraphTok[] = []
    let gap = true
    rawLine.split('**').forEach((part, idx) => {
      const b = idx % 2 === 1
      for (const piece of part.split(/(\s+)/)) {
        if (!piece) continue
        if (/^\s+$/.test(piece)) {
          gap = true
          continue
        }
        const last = words[words.length - 1]
        if (last && !gap) last.push({ text: piece, bold: b })
        else words.push([{ text: piece, bold: b }])
        gap = false
      }
    })
    if (!words.length) {
      lines.push([])
      continue
    }
    let cur: ParagraphTok[] = []
    let curW = 0
    for (const w of words) {
      const ww = wordW(w)
      if (cur.length && curW + space + ww > maxWidth) {
        lines.push(cur)
        cur = []
        curW = 0
      }
      curW += (cur.length ? space : 0) + ww
      cur.push(w)
    }
    if (cur.length) lines.push(cur)
  }
  return lines
}

function drawParagraphLines(page: PDFPage, lines: ParagraphTok[][], o: { x: number; top: number; size: number; lineGap: number; regular: PDFFont; bold: PDFFont; color: ReturnType<typeof hexToRgb> }): void {
  const space = o.regular.widthOfTextAtSize(' ', o.size)
  // `top` is the top of the em box; the baseline is one ascender (~0.97 em) below.
  let baseline = o.top - o.size * 0.97
  for (const line of lines) {
    let x = o.x
    line.forEach((word, i) => {
      if (i > 0) x += space
      for (const r of word) {
        const f = r.bold ? o.bold : o.regular
        page.drawText(r.text, { x, y: baseline, size: o.size, font: f, color: o.color })
        x += f.widthOfTextAtSize(r.text, o.size)
      }
    })
    baseline -= o.lineGap
  }
}

async function basePage(doc: PDFDocument, template: RenderInput['template']): Promise<PDFPage> {
  if (template.type === 'pdf') {
    const src = await PDFDocument.load(template.bytes)
    const copied = (await doc.copyPages(src, [0]))[0]
    if (!copied) throw new Error('The template PDF has no pages.')
    doc.addPage(copied)
    return copied
  }
  // Image template: full-bleed on a page the size of the image.
  const img = isPng(template.bytes) ? await doc.embedPng(template.bytes) : await doc.embedJpg(template.bytes)
  const page = doc.addPage([img.width, img.height])
  page.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height })
  return page
}

function isPng(b: Buffer): boolean {
  return b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
}

// Latin look-alikes from other scripts (Cyrillic/Greek) that have no glyph in
// Montserrat and would otherwise render as a ▯ (.notdef) box. Mapped to ASCII
// so an ID or code that was pasted with a stray look-alike still prints right.
const CONFUSABLES: Record<string, string> = {
  А: 'A', В: 'B', Е: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', Х: 'X',
  а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', х: 'x', у: 'y',
  Α: 'A', Β: 'B', Ε: 'E', Ζ: 'Z', Η: 'H', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Ο: 'O', Ρ: 'P', Τ: 'T', Υ: 'Y', Χ: 'X',
}

/**
 * Make a value safe to draw: normalise compatibility forms (full-width, ligatures),
 * drop control / zero-width / BOM characters that render as a box, and — for codes —
 * swap cross-script look-alike letters for their ASCII equivalents.
 */
/**
 * Fill the tags an admin can write in the certificate text with this
 * certificate's own details, e.g. "held on {programme_date}" → "held on
 * 14 December 2026". Unknown tags are left as typed.
 */
export function fillTags(text: string, v: CertificateValues): string {
  const tags: Record<string, string> = {
    programme_date: v.program_date,
    program_date: v.program_date,
    issue_date: v.issue_date,
    issued_date: v.issue_date,
    course: v.program,
    course_name: v.program,
    course_code: v.course_code,
    name: v.name,
    certificate_id: v.certificate_id,
  }
  return text.replace(/\{\s*([a-z_]+)\s*\}/gi, (m, k: string) => {
    const val = tags[k.toLowerCase()]
    return val ? val : m
  })
}

function sanitizeText(raw: string, mapConfusables: boolean): string {
  const out: string[] = []
  for (const ch of raw.normalize('NFKC')) {
    const cp = ch.codePointAt(0)!
    // Drop C0/C1 controls, soft hyphen, zero-width marks, line/para separators and BOM.
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f) || cp === 0xad || (cp >= 0x200b && cp <= 0x200f) || cp === 0x2028 || cp === 0x2029 || cp === 0x2060 || cp === 0xfeff) continue
    // Map Greek/Cyrillic look-alike letters to ASCII for codes.
    if (mapConfusables && ((cp >= 0x370 && cp <= 0x3ff) || (cp >= 0x400 && cp <= 0x4ff))) {
      out.push(CONFUSABLES[ch] ?? ch)
      continue
    }
    out.push(ch)
  }
  return out.join('')
}

export function isPdfBytes(b: Buffer): boolean {
  return b.length > 4 && b.subarray(0, 5).toString('latin1') === '%PDF-'
}

/** The type and page/pixel size of an uploaded template, for the placeholder editor. */
export async function measureTemplate(bytes: Buffer): Promise<{ type: 'image' | 'pdf'; width: number; height: number }> {
  if (isPdfBytes(bytes)) {
    const doc = await PDFDocument.load(bytes)
    const { width, height } = doc.getPage(0).getSize()
    return { type: 'pdf', width, height }
  }
  const doc = await PDFDocument.create()
  const img = isPng(bytes) ? await doc.embedPng(bytes) : await doc.embedJpg(bytes)
  return { type: 'image', width: img.width, height: img.height }
}

export async function renderCertificate(input: RenderInput): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const page = await basePage(doc, input.template)
  const regular = await doc.embedFont(StandardFonts.Helvetica)
  const bold = await doc.embedFont(StandardFonts.HelveticaBold)

  // Embed Montserrat only when a placeholder asks for it (keeps output small otherwise).
  let montBold: PDFFont | undefined
  let montRegular: PDFFont | undefined
  if (input.placeholders.some((p) => p.font === 'montserrat')) {
    doc.registerFontkit(fontkit)
    montBold = await doc.embedFont(montserratBytes.bold(), { subset: true })
    montRegular = await doc.embedFont(montserratBytes.regular(), { subset: true })
  }
  const pickFont = (p: Placeholder): PDFFont => {
    if (p.font === 'montserrat' && montBold && montRegular) return p.bold ? montBold : montRegular
    return p.bold ? bold : regular
  }

  const { width: W, height: H } = page.getSize()
  // The page's coordinate origin is the MediaBox lower-left, which is not always (0,0)
  // (Canva PDFs offset it). Add that offset so fractions map to the VISIBLE page.
  const mb = page.getMediaBox()

  for (const p of input.placeholders) {
    // Codes/IDs get look-alike letters mapped to ASCII; prose only gets cleaned.
    let raw = (input.values[p.field] ?? '').toString()
    // The certificate text can mention this certificate's dates/course via tags.
    if (p.field === 'description') raw = fillTags(raw, input.values)
    let value = sanitizeText(raw, p.field !== 'description').trim()
    // The participant name is printed in capitals by default.
    if (p.field === 'name') value = value.toUpperCase()
    if (!value) continue

    // Multi-line body/description: wrap to a box, honour **bold**, cover the baked
    // paragraph. yPct is the TOP of the block (not the centre).
    if (p.multiline) {
      const parRegular = p.font === 'montserrat' && montRegular ? montRegular : regular
      const parBold = p.font === 'montserrat' && montBold ? montBold : bold
      const x0 = mb.x + (p.xPct || 0) * W
      const topY = mb.y + H - (p.yPct || 0) * H
      const boxW = Math.max(40, (p.boxW || p.coverW || 0.5) * W)
      // Available height = the baked paragraph's own height, so custom text of any
      // length fits in its place: start at the detected size and shrink until the
      // wrapped lines fit, rather than overflowing onto the badge/signature below.
      const availH = (p.coverH && p.coverH > 0 ? p.coverH : 0.14) * H
      let size = Math.max(7, Math.round((p.sizePct || 0.03) * H))
      let lines = wrapParagraph(value, boxW, size, parRegular, parBold)
      while (size > 7 && lines.length * size * 1.34 > availH) {
        size -= 1
        lines = wrapParagraph(value, boxW, size, parRegular, parBold)
      }
      const lineGap = size * 1.34
      if (p.cover) {
        const ch = (p.coverH && p.coverH > 0 ? p.coverH * H : size * 4) + 0.8 * size
        const cw = (p.coverW && p.coverW > 0 ? p.coverW * W : boxW) + 0.6 * size
        page.drawRectangle({ x: x0 - 0.15 * size, y: topY + 0.3 * size - ch, width: cw, height: ch, color: hexToRgb(p.coverColor || '#000000') })
      }
      drawParagraphLines(page, lines, { x: x0, top: topY, size, lineGap, regular: parRegular, bold: parBold, color: hexToRgb(p.color || '#ffffff') })
      continue
    }

    const font = pickFont(p)
    // Unrounded so values match the template's own text size exactly.
    let size = Math.max(6, (p.sizePct || 0.04) * H)
    // The name can be scaled per generation (it's often baked very large).
    if (p.field === 'name' && input.nameScale && input.nameScale > 0) size = Math.max(6, size * input.nameScale)
    const margin = 0.04 * W
    const x0 = mb.x + (p.xPct || 0) * W
    // Space the text actually has, measured from its anchor toward the nearer edge,
    // so a long left-/right-anchored value shrinks instead of running off the page.
    const avail =
      p.align === 'left' ? W - x0 - margin : p.align === 'right' ? x0 - margin : 2 * Math.min(x0, W - x0) - margin
    if (p.fit !== false) size = fitSize(font, value, size, Math.max(10, avail))
    const textWidth = font.widthOfTextAtSize(value, size)
    const x = p.align === 'center' ? x0 - textWidth / 2 : p.align === 'right' ? x0 - textWidth : x0
    // (xPct, yPct) is the VISUAL CENTRE of the text, matching the admin editor:
    // horizontally anchored by `align`, vertically centred on the point. pdf-lib's
    // y is the baseline (from the bottom), and the cap centre sits ~0.35*size above it.
    const centreY = mb.y + H - (p.yPct || 0) * H
    // Hide placeholder text baked into the template with a solid box, then print on top.
    if (p.cover) {
      const ch = p.coverH && p.coverH > 0 ? p.coverH * H : 1.4 * size
      let cw: number
      let cx: number
      if (p.coverW && p.coverW > 0) {
        // Explicit width (from auto-mapping): hide exactly the baked label, anchored
        // like the text, so a short value can't leave the baked text peeking out.
        cw = Math.max(p.coverW * W, textWidth) + 0.3 * size + Math.max(0, p.coverPad || 0) * W
        // Left-anchored exactly at the value start so a cover never reaches back
        // over a preceding baked label (e.g. "Certificate ID:").
        cx = p.align === 'center' ? x0 - cw / 2 : p.align === 'right' ? x0 - cw : x0
      } else {
        cw = textWidth + 0.6 * size + Math.max(0, p.coverPad || 0) * W
        cx = x + textWidth / 2 - cw / 2
      }
      page.drawRectangle({ x: cx, y: centreY - ch / 2, width: cw, height: ch, color: hexToRgb(p.coverColor || '#000000') })
    }
    const y = centreY - 0.35 * size
    page.drawText(value, { x, y, size, font, color: hexToRgb(p.color || '#111111') })
  }

  if (input.revoked) {
    const stamp = await doc.embedFont(StandardFonts.HelveticaBold)
    const size = Math.round(0.14 * Math.min(W, H))
    const text = 'REVOKED'
    const tw = stamp.widthOfTextAtSize(text, size)
    page.drawText(text, {
      x: W / 2 - (tw / 2) * Math.cos(Math.PI / 6),
      y: H / 2 - (tw / 2) * Math.sin(Math.PI / 6),
      size,
      font: stamp,
      color: rgb(0.8, 0.1, 0.1),
      opacity: 0.35,
      rotate: degrees(30),
    })
  }

  return doc.save()
}

/** Overlay a translucent REVOKED stamp onto an already-generated certificate PDF. */
export async function stampRevoked(pdfBytes: Buffer): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdfBytes)
  const page = doc.getPage(0)
  const { width: W, height: H } = page.getSize()
  const font = await doc.embedFont(StandardFonts.HelveticaBold)
  const size = Math.round(0.14 * Math.min(W, H))
  const text = 'REVOKED'
  const tw = font.widthOfTextAtSize(text, size)
  page.drawText(text, {
    x: W / 2 - (tw / 2) * Math.cos(Math.PI / 6),
    y: H / 2 - (tw / 2) * Math.sin(Math.PI / 6),
    size,
    font,
    color: rgb(0.8, 0.1, 0.1),
    opacity: 0.35,
    rotate: degrees(30),
  })
  return doc.save()
}

/** A plain fallback template (used when none is chosen), so generation always works. */
export async function blankTemplate(title = 'Certificate'): Promise<{ bytes: Buffer; type: 'pdf' }> {
  const doc = await PDFDocument.create()
  const page = doc.addPage([842, 595]) // A4 landscape, points
  page.drawRectangle({ x: 0, y: 0, width: 842, height: 595, color: rgb(1, 1, 1) })
  page.drawRectangle({ x: 20, y: 20, width: 802, height: 555, borderColor: rgb(0.9, 0.37, 0), borderWidth: 3 })
  const font = await doc.embedFont(StandardFonts.HelveticaBold)
  const tw = font.widthOfTextAtSize(title, 34)
  page.drawText(title, { x: 421 - tw / 2, y: 470, size: 34, font, color: rgb(0.1, 0.1, 0.1) })
  const bytes = await doc.save()
  return { bytes: Buffer.from(bytes), type: 'pdf' }
}
