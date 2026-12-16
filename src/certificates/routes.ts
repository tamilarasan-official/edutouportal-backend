import { Router, type NextFunction, type Request, type Response } from 'express'
import rateLimit from 'express-rate-limit'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import type { Archiver } from 'archiver'
import * as archiverNs from 'archiver'
import multer from 'multer'

// archiver's ESM build exports ZipArchive as a value; its types don't always
// name it, so reach it through the namespace with an explicit constructor type.
const ZipArchive = (archiverNs as unknown as { ZipArchive: new (options?: { zlib?: { level?: number } }) => Archiver }).ZipArchive
import { config } from '../config.js'
import { query, queryOne, type SqlParam } from '../db/pool.js'
import { requireRole } from '../middleware/auth.js'
import { queueCertificateEmail, processOutbox } from '../notify/outbox.js'
import { certificateEmail } from '../notify/templates.js'
import { buildId, FORMAT_COLUMNS, formatInput, formatPatch, listFormats, nextCertificateId, previewCertificateId, toFormat, type FormatRow } from './ids.js'
import { blankTemplate, measureTemplate, renderCertificate, stampRevoked, type Placeholder } from './render.js'
import { detectPlaceholders, MAP_VERSION } from './detect.js'
import { certPdfKey, deleteCertFile, downloadToken, getCertFile, putCertFile, templateKey } from './store.js'

/** Record an admin action against a certificate, for the audit trail. */
async function audit(req: Request, action: string, certUuid: string | null, certificateId: string | null, detail: Record<string, unknown> = {}): Promise<void> {
  try {
    await query(
      `INSERT INTO cert_audit_log (cert_uuid, certificate_id, action, actor_id, detail) VALUES ($1, $2, $3, $4, $5)`,
      [certUuid, certificateId, action, req.actor?.userId ?? null, JSON.stringify(detail)]
    )
  } catch (err) {
    console.error('[certificates] audit write failed', err)
  }
}

/**
 * Certificate verification.
 *
 * Public (edutou.in/verify-certificate and /certifications)
 *   GET    /api/cms/certificates/:certificateId     is this ID genuine?
 *
 * Admin (role: admin)
 *   GET    /api/cms/admin/certificates               list, search, counts
 *   POST   /api/cms/admin/certificates               add one
 *   POST   /api/cms/admin/certificates/import        add many (CSV / pasted from Excel)
 *   PUT    /api/cms/admin/certificates/:id           edit, revoke, restore
 *   DELETE /api/cms/admin/certificates/:id           remove a wrong entry
 *
 * The public answer only ever carries the name on the certificate, the course
 * and the date: what is printed on the certificate itself.
 */
export const certificatesRouter = Router()

const wrap =
  (fn: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next)
  }

const admin = requireRole('admin')

/** "edufsf 0101252" -> "EDUFSF0101252". */
export function normaliseId(raw: string): string {
  return raw.normalize('NFKC').toUpperCase().replace(/\s+/g, '')
}
const ID_RE = /^[A-Z0-9][A-Z0-9/_-]{2,59}$/

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/**
 * Dates the way they come out of Excel and Google Sheets in India:
 * 2025-03-12, 12/03/2025, 12-03-2025, 12.03.25, 12 Mar 2025, Mar 12, 2025.
 * Day first when it is ambiguous. Returns YYYY-MM-DD, '' for blank, null when unreadable.
 */
export function parseDate(raw: string): string | null {
  const s = raw.trim()
  if (!s) return ''
  const ymd = (y: number, m: number, d: number) => {
    if (y < 100) y += 2000
    const dt = new Date(Date.UTC(y, m - 1, d))
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null
    if (y < 2000 || y > 2100) return null
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
  }
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/)
  if (m) return ymd(+m[1]!, +m[2]!, +m[3]!)
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/)
  if (m) return ymd(+m[3]!, +m[2]!, +m[1]!)
  m = s.match(/^(\d{1,2})(?:st|nd|rd|th)?[\s-]+([a-z]{3})[a-z]*\.?,?[\s-]+(\d{2}|\d{4})$/i)
  if (m) {
    const mi = MONTHS.indexOf(m[2]!.toLowerCase())
    return mi < 0 ? null : ymd(+m[3]!, mi + 1, +m[1]!)
  }
  m = s.match(/^([a-z]{3})[a-z]*\.?[\s-]+(\d{1,2})(?:st|nd|rd|th)?,?[\s-]+(\d{2}|\d{4})$/i)
  if (m) {
    const mi = MONTHS.indexOf(m[1]!.toLowerCase())
    return mi < 0 ? null : ymd(+m[3]!, mi + 1, +m[2]!)
  }
  return null
}

const text = (max: number) =>
  z
    .string()
    .optional()
    .default('')
    .transform((v) => v.trim().replace(/\s+/g, ' ').slice(0, max))

const certificateInput = z.object({
  certificateId: z
    .string()
    .transform(normaliseId)
    .pipe(z.string().regex(ID_RE, 'Certificate ID: 3 to 60 letters and numbers (- / _ allowed).')),
  name: text(120),
  courseCode: text(40).transform((v) => v.toUpperCase()),
  courseName: text(160),
  issuedOn: z
    .string()
    .optional()
    .default('')
    .transform((v, ctx) => {
      const d = parseDate(v)
      if (d === null) {
        ctx.addIssue({ code: 'custom', message: `Issued on: "${v}" is not a date. Use 12-03-2025 or 2025-03-12.` })
        return z.NEVER
      }
      return d
    }),
  status: z.enum(['valid', 'revoked']).optional().default('valid'),
})
type CertificateInput = z.output<typeof certificateInput>

interface Row {
  id: string
  certificate_id: string
  holder_name: string
  description: string | null
  name_scale: number | null
  course_code: string
  course_name: string
  issued_on: string | null
  status: 'valid' | 'revoked'
  program_type: string | null
  participant_email: string
  program_date: string | null
  template_id: string | null
  file_status: 'none' | 'generated'
  published: boolean
  email_status: 'none' | 'pending' | 'sent' | 'failed'
  verify_count: number
  last_verified_at: Date | null
  created_at: Date
  updated_at: Date
}

const COLUMNS = `id, certificate_id, holder_name, description, name_scale, course_code, course_name, to_char(issued_on, 'YYYY-MM-DD') AS issued_on,
  status, program_type, participant_email, to_char(program_date, 'YYYY-MM-DD') AS program_date, template_id,
  file_status, published, email_status, verify_count, last_verified_at, created_at, updated_at`

const toAdmin = (r: Row) => ({
  id: r.id,
  certificateId: r.certificate_id,
  name: r.holder_name,
  courseCode: r.course_code,
  courseName: r.course_name,
  issuedOn: r.issued_on,
  status: r.status,
  programType: r.program_type,
  participantEmail: r.participant_email,
  programDate: r.program_date,
  templateId: r.template_id,
  hasPdf: r.file_status === 'generated',
  published: r.published,
  emailStatus: r.email_status,
  verifyCount: r.verify_count,
  lastVerifiedAt: r.last_verified_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})

function validationError(res: Response, error: z.ZodError) {
  res.status(422).json({
    error: {
      message: error.issues[0]?.message ?? 'Some fields are invalid',
      code: 'VALIDATION',
      details: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    },
  })
}

// ---------------------------------------------------------------------------
// Public
// ---------------------------------------------------------------------------

// Generous for a person typing, far too slow to guess IDs.
const verifyLimiter =
  config.NODE_ENV === 'test'
    ? (_req: Request, _res: Response, next: () => void) => next()
    : rateLimit({
        windowMs: 10 * 60 * 1000,
        limit: 40,
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        message: { error: { message: 'Too many checks. Please try again in a few minutes.', code: 'RATE_LIMITED' } },
      })

certificatesRouter.get(
  '/certificates/:certificateId',
  verifyLimiter,
  wrap(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    const id = normaliseId(String(req.params.certificateId ?? ''))
    if (!ID_RE.test(id)) {
      res.json({ data: { found: false, certificateId: id } })
      return
    }
    const r = await queryOne<Row>(
      `UPDATE certificates SET verify_count = verify_count + 1, last_verified_at = now()
       WHERE certificate_id = $1 RETURNING ${COLUMNS}`,
      [id]
    )
    if (!r) {
      res.json({ data: { found: false, certificateId: id } })
      return
    }
    res.json({
      data: {
        found: true,
        certificateId: r.certificate_id,
        status: r.status,
        name: r.holder_name,
        courseCode: r.course_code,
        courseName: r.course_name,
        issuedOn: r.issued_on,
      },
    })
  })
)

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

certificatesRouter.get(
  '/admin/certificates',
  admin,
  wrap(async (req, res) => {
    const q = String(req.query.q ?? '').trim()
    const status = String(req.query.status ?? '')
    const course = String(req.query.course ?? '').trim().toUpperCase()
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 1000)
    const offset = Math.max(Number(req.query.offset) || 0, 0)

    const where: string[] = []
    const params: SqlParam[] = []
    if (q) {
      params.push(`%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`, `%${normaliseId(q).replace(/[\\%_]/g, (c) => '\\' + c)}%`)
      where.push(
        `(certificate_id LIKE $${params.length} OR holder_name ILIKE $${params.length - 1} OR course_name ILIKE $${params.length - 1} OR course_code ILIKE $${params.length - 1})`
      )
    }
    if (status === 'valid' || status === 'revoked') {
      params.push(status)
      where.push(`status = $${params.length}`)
    }
    if (course) {
      params.push(course)
      where.push(`course_code = $${params.length}`)
    }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : ''

    const [rows, total, stats, courses] = await Promise.all([
      query<Row>(`SELECT ${COLUMNS} FROM certificates ${w} ORDER BY created_at DESC, certificate_id LIMIT ${limit} OFFSET ${offset}`, params),
      queryOne<{ n: number }>(`SELECT count(*)::int AS n FROM certificates ${w}`, params),
      queryOne<{ total: number; valid: number; revoked: number; checks: number; checked: number; checks7d: number }>(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE status = 'valid')::int AS valid,
                count(*) FILTER (WHERE status = 'revoked')::int AS revoked,
                coalesce(sum(verify_count), 0)::int AS checks,
                count(*) FILTER (WHERE verify_count > 0)::int AS checked,
                count(*) FILTER (WHERE last_verified_at > now() - interval '7 days')::int AS checks7d
         FROM certificates`
      ),
      query<{ code: string; name: string; n: number }>(
        `SELECT course_code AS code, mode() WITHIN GROUP (ORDER BY course_name) AS name, count(*)::int AS n
         FROM certificates WHERE course_code <> '' GROUP BY course_code ORDER BY n DESC, course_code LIMIT 100`
      ),
    ])
    res.json({ data: rows.map(toAdmin), total: total?.n ?? 0, stats, courses })
  })
)

// Add one. Either give a certificate ID, or leave it blank and pick a programme
// type to have the next ID generated automatically.
const dateField = (label: string) =>
  z
    .string()
    .optional()
    .default('')
    .transform((v, ctx) => {
      const d = parseDate(v)
      if (d === null) {
        ctx.addIssue({ code: 'custom', message: `${label}: "${v}" is not a date. Use 12-03-2025 or 2025-03-12.` })
        return z.NEVER
      }
      return d
    })

const emailField = z
  .string()
  .optional()
  .default('')
  .transform((v) => v.trim().toLowerCase())
  .pipe(z.string().refine((v) => v === '' || /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v), 'Enter a valid email or leave it blank.'))

const addOneSchema = z.object({
  certificateId: z.string().optional().default(''),
  programType: z.string().trim().toLowerCase().optional().default(''),
  name: text(120),
  email: emailField,
  courseCode: text(40).transform((v) => v.toUpperCase()),
  courseName: text(160),
  issuedOn: dateField('Issued on'),
  programDate: dateField('Programme date'),
  status: z.enum(['valid', 'revoked']).optional().default('valid'),
})

certificatesRouter.post(
  '/admin/certificates',
  admin,
  wrap(async (req, res) => {
    const parsed = addOneSchema.safeParse(req.body ?? {})
    if (!parsed.success) return validationError(res, parsed.error)
    const c = parsed.data
    const givenId = normaliseId(c.certificateId)
    const programType = c.programType || null

    const insert = (certId: string) =>
      queryOne<Row>(
        `INSERT INTO certificates (certificate_id, holder_name, participant_email, course_code, course_name, issued_on, program_date, status, program_type)
         VALUES ($1, $2, $3, $4, $5, NULLIF($6, '')::date, NULLIF($7, '')::date, $8, $9)
         ON CONFLICT (certificate_id) DO NOTHING
         RETURNING ${COLUMNS}`,
        [certId, c.name, c.email, c.courseCode, c.courseName, c.issuedOn, c.programDate, c.status, programType]
      )

    // A typed-in ID.
    if (givenId) {
      if (!ID_RE.test(givenId)) {
        res.status(422).json({ error: { message: 'Certificate ID: 3 to 60 letters and numbers (- / _ allowed).', code: 'VALIDATION', errors: { certificateId: 'Invalid certificate ID.' } } })
        return
      }
      const r = await insert(givenId)
      if (!r) {
        res.status(409).json({ error: { message: `${givenId} is already added.`, code: 'DUPLICATE' } })
        return
      }
      await audit(req, 'created', r.id, r.certificate_id, { source: 'manual' })
      res.status(201).json({ data: toAdmin(r) })
      return
    }

    // No ID: generate one from the chosen programme type, retrying if the
    // generated value happens to already exist (e.g. a manual ID used it).
    if (!programType) {
      res.status(422).json({ error: { message: 'Enter a certificate ID, or choose a programme type to generate one.', code: 'VALIDATION', errors: { certificateId: 'Enter an ID or pick a programme type.' } } })
      return
    }
    for (let attempt = 0; attempt < 10; attempt++) {
      const certId = await nextCertificateId(programType)
      if (!certId) {
        res.status(422).json({ error: { message: `Unknown programme type "${programType}". Add it under ID formats first.`, code: 'VALIDATION', errors: { programType: 'Unknown programme type.' } } })
        return
      }
      const r = await insert(certId)
      if (r) {
        await audit(req, 'created', r.id, r.certificate_id, { source: 'generated', programType })
        res.status(201).json({ data: toAdmin(r) })
        return
      }
    }
    res.status(409).json({ error: { message: 'Could not generate a free certificate ID. Check the ID format sequence.', code: 'DUPLICATE' } })
  })
)

const importRow = z.object({
  certificateId: z.string().optional().default(''),
  name: text(120),
  email: emailField,
  courseCode: text(40).transform((v) => v.toUpperCase()),
  courseName: text(160),
  issuedOn: dateField('Issued on'),
  programDate: dateField('Programme date'),
})
type ImportRow = z.output<typeof importRow>

const importSchema = z.object({
  rows: z.array(z.record(z.string(), z.unknown())).min(1, 'The file has no rows.').max(10000, 'Upload at most 10,000 rows at a time.'),
  /** When set, blank certificate IDs are generated for this programme type. */
  programType: z.string().trim().toLowerCase().optional().default(''),
  /** What to do with an ID that is already there. */
  existing: z.enum(['skip', 'update']).default('skip'),
})

certificatesRouter.post(
  '/admin/certificates/import',
  admin,
  wrap(async (req, res) => {
    const parsed = importSchema.safeParse(req.body ?? {})
    if (!parsed.success) return validationError(res, parsed.error)
    const programType = parsed.data.programType

    const errors: { row: number; certificateId: string; message: string }[] = []
    const byId = new Map<string, ImportRow>()
    let repeated = 0

    for (let i = 0; i < parsed.data.rows.length; i++) {
      const raw = parsed.data.rows[i]!
      const str = (v: unknown) => (v === null || v === undefined ? '' : String(v))
      const c = importRow.safeParse({
        certificateId: str(raw.certificateId),
        name: str(raw.name),
        email: str(raw.email),
        courseCode: str(raw.courseCode),
        courseName: str(raw.courseName),
        issuedOn: str(raw.issuedOn),
        programDate: str(raw.programDate),
      })
      if (!c.success) {
        errors.push({ row: i + 1, certificateId: str(raw.certificateId), message: c.error.issues[0]?.message ?? 'Invalid row' })
        continue
      }
      let id = normaliseId(c.data.certificateId)
      if (id && !ID_RE.test(id)) {
        errors.push({ row: i + 1, certificateId: id, message: 'Certificate ID: 3 to 60 letters and numbers (- / _ allowed).' })
        continue
      }
      if (!id) {
        if (!programType) {
          errors.push({ row: i + 1, certificateId: '', message: 'No certificate ID. Choose a programme type to generate IDs, or add an ID column.' })
          continue
        }
        const gen = await nextCertificateId(programType)
        if (!gen) {
          errors.push({ row: i + 1, certificateId: '', message: `Unknown programme type "${programType}".` })
          continue
        }
        id = gen
      }
      const row = { ...c.data, certificateId: id }
      const first = byId.get(id)
      if (first) {
        repeated++
        for (const k of ['name', 'email', 'courseCode', 'courseName', 'issuedOn', 'programDate'] as const) if (!first[k]) first[k] = row[k]
        continue
      }
      byId.set(id, row)
    }

    const list = [...byId.values()]
    let added = 0
    let updated = 0
    if (list.length) {
      const cols = {
        id: list.map((c) => c.certificateId),
        name: list.map((c) => c.name),
        email: list.map((c) => c.email),
        code: list.map((c) => c.courseCode),
        course: list.map((c) => c.courseName),
        date: list.map((c) => c.issuedOn),
        pdate: list.map((c) => c.programDate),
      }
      // Update only fills in what the file has: a blank cell never wipes a saved value.
      const onConflict =
        parsed.data.existing === 'update'
          ? `DO UPDATE SET
               holder_name       = COALESCE(NULLIF(EXCLUDED.holder_name, ''), certificates.holder_name),
               participant_email = COALESCE(NULLIF(EXCLUDED.participant_email, ''), certificates.participant_email),
               course_code       = COALESCE(NULLIF(EXCLUDED.course_code, ''), certificates.course_code),
               course_name       = COALESCE(NULLIF(EXCLUDED.course_name, ''), certificates.course_name),
               issued_on         = COALESCE(EXCLUDED.issued_on, certificates.issued_on),
               program_date      = COALESCE(EXCLUDED.program_date, certificates.program_date),
               updated_at        = now()`
          : 'DO NOTHING'
      const done = await query<{ inserted: boolean }>(
        `INSERT INTO certificates (certificate_id, holder_name, participant_email, course_code, course_name, issued_on, program_date, program_type)
         SELECT t.id, t.name, t.email, t.code, t.course, NULLIF(t.date, '')::date, NULLIF(t.pdate, '')::date, NULLIF($8, '')
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[]) AS t(id, name, email, code, course, date, pdate)
         ON CONFLICT (certificate_id) ${onConflict}
         RETURNING (xmax = 0) AS inserted`,
        [cols.id, cols.name, cols.email, cols.code, cols.course, cols.date, cols.pdate, programType]
      )
      added = done.filter((d) => d.inserted).length
      updated = done.length - added
    }
    if (added || updated) await audit(req, 'imported', null, null, { added, updated, programType })
    res.json({
      data: {
        added,
        updated,
        alreadyThere: list.length - added - updated,
        repeatedInFile: repeated,
        errors: errors.slice(0, 200),
        errorCount: errors.length,
      },
    })
  })
)

const updateSchema = z.object({
  certificateId: certificateInput.shape.certificateId.optional(),
  name: text(120).optional(),
  email: emailField.optional(),
  courseCode: text(40).transform((v) => v.toUpperCase()).optional(),
  courseName: text(160).optional(),
  issuedOn: dateField('Issued on').optional(),
  programDate: dateField('Programme date').optional(),
  status: z.enum(['valid', 'revoked']).optional(),
  published: z.boolean().optional(),
})

certificatesRouter.put(
  '/admin/certificates/:id',
  admin,
  wrap(async (req, res) => {
    const id = String(req.params.id ?? '')
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: { message: 'Certificate not found', code: 'NOT_FOUND' } })
      return
    }
    // Only the fields sent are changed.
    const body = (req.body ?? {}) as Record<string, unknown>
    const parsed = updateSchema.safeParse(body)
    if (!parsed.success) return validationError(res, parsed.error)
    const c = parsed.data
    const sets: string[] = []
    const params: SqlParam[] = []
    const set = (col: string, v: SqlParam, cast = '') => {
      params.push(v)
      sets.push(`${col} = $${params.length}${cast}`)
    }
    if ('certificateId' in body && c.certificateId) set('certificate_id', c.certificateId)
    if ('name' in body) set('holder_name', c.name ?? '')
    if ('email' in body) set('participant_email', c.email ?? '')
    if ('courseCode' in body) set('course_code', c.courseCode ?? '')
    if ('courseName' in body) set('course_name', c.courseName ?? '')
    if ('issuedOn' in body) {
      params.push(c.issuedOn ?? '')
      sets.push(`issued_on = NULLIF($${params.length}, '')::date`)
    }
    if ('programDate' in body) {
      params.push(c.programDate ?? '')
      sets.push(`program_date = NULLIF($${params.length}, '')::date`)
    }
    if ('published' in body) set('published', c.published ?? false)
    if ('status' in body) set('status', c.status ?? 'valid')
    if (!sets.length) {
      res.status(422).json({ error: { message: 'Nothing to change', code: 'VALIDATION' } })
      return
    }
    params.push(id)
    try {
      const r = await queryOne<Row>(
        `UPDATE certificates SET ${sets.join(', ')}, updated_at = now() WHERE id = $${params.length} RETURNING ${COLUMNS}`,
        params
      )
      if (!r) {
        res.status(404).json({ error: { message: 'Certificate not found', code: 'NOT_FOUND' } })
        return
      }
      const action = 'status' in body ? (r.status === 'revoked' ? 'revoked' : 'restored') : 'updated'
      await audit(req, action, r.id, r.certificate_id, { fields: Object.keys(body) })
      res.json({ data: toAdmin(r) })
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        res.status(409).json({ error: { message: `${c.certificateId} is already added.`, code: 'DUPLICATE' } })
        return
      }
      throw err
    }
  })
)

certificatesRouter.delete(
  '/admin/certificates/:id',
  admin,
  wrap(async (req, res) => {
    const id = String(req.params.id ?? '')
    const r = /^[0-9a-f-]{36}$/i.test(id)
      ? await queryOne<{ id: string; certificate_id: string }>(`DELETE FROM certificates WHERE id = $1 RETURNING id, certificate_id`, [id])
      : null
    if (!r) {
      res.status(404).json({ error: { message: 'Certificate not found', code: 'NOT_FOUND' } })
      return
    }
    // cert_uuid is set null by the FK on delete, so keep the business id for the trail.
    await audit(req, 'deleted', null, r.certificate_id, {})
    res.json({ data: { deleted: true } })
  })
)

// ---------------------------------------------------------------------------
// Admin: certificate ID formats (the ID generator) and history
// ---------------------------------------------------------------------------

certificatesRouter.get(
  '/admin/certificates/id-formats',
  admin,
  wrap(async (_req, res) => {
    res.json({ data: await listFormats() })
  })
)

certificatesRouter.post(
  '/admin/certificates/id-formats',
  admin,
  wrap(async (req, res) => {
    const parsed = formatInput.safeParse(req.body ?? {})
    if (!parsed.success) return validationError(res, parsed.error)
    const d = parsed.data
    try {
      const r = await queryOne<FormatRow>(
        `INSERT INTO cert_id_formats (key, label, prefix, include_year, year, separator, seq_padding, next_seq)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${FORMAT_COLUMNS}`,
        [d.key, d.label, d.prefix, d.includeYear, d.year, d.separator, d.seqPadding, d.nextSeq]
      )
      res.status(201).json({ data: toFormat(r!) })
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        res.status(409).json({ error: { message: `A format with key "${d.key}" already exists.`, code: 'DUPLICATE' } })
        return
      }
      throw err
    }
  })
)

certificatesRouter.put(
  '/admin/certificates/id-formats/:id',
  admin,
  wrap(async (req, res) => {
    const id = String(req.params.id ?? '')
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: { message: 'Format not found', code: 'NOT_FOUND' } })
      return
    }
    const parsed = formatPatch.safeParse(req.body ?? {})
    if (!parsed.success) return validationError(res, parsed.error)
    const map: Record<string, string> = {
      key: 'key',
      label: 'label',
      prefix: 'prefix',
      includeYear: 'include_year',
      year: 'year',
      separator: 'separator',
      seqPadding: 'seq_padding',
      nextSeq: 'next_seq',
    }
    const sets: string[] = []
    const params: SqlParam[] = []
    for (const [k, col] of Object.entries(map)) {
      if (k in (req.body as object) && (parsed.data as Record<string, unknown>)[k] !== undefined) {
        params.push((parsed.data as Record<string, SqlParam>)[k]!)
        sets.push(`${col} = $${params.length}`)
      }
    }
    if (!sets.length) {
      res.status(422).json({ error: { message: 'Nothing to change', code: 'VALIDATION' } })
      return
    }
    params.push(id)
    try {
      const r = await queryOne<FormatRow>(`UPDATE cert_id_formats SET ${sets.join(', ')}, updated_at = now() WHERE id = $${params.length} RETURNING ${FORMAT_COLUMNS}`, params)
      if (!r) {
        res.status(404).json({ error: { message: 'Format not found', code: 'NOT_FOUND' } })
        return
      }
      res.json({ data: toFormat(r) })
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        res.status(409).json({ error: { message: 'Another format already uses that key.', code: 'DUPLICATE' } })
        return
      }
      throw err
    }
  })
)

certificatesRouter.delete(
  '/admin/certificates/id-formats/:id',
  admin,
  wrap(async (req, res) => {
    const id = String(req.params.id ?? '')
    const r = /^[0-9a-f-]{36}$/i.test(id) ? await queryOne(`DELETE FROM cert_id_formats WHERE id = $1 RETURNING id`, [id]) : null
    if (!r) {
      res.status(404).json({ error: { message: 'Format not found', code: 'NOT_FOUND' } })
      return
    }
    res.json({ data: { deleted: true } })
  })
)

/** The next ID a type would produce, without consuming a number. */
certificatesRouter.get(
  '/admin/certificates/id-formats/:key/preview',
  admin,
  wrap(async (req, res) => {
    const next = await previewCertificateId(String(req.params.key ?? '').toLowerCase())
    if (next === null) {
      res.status(404).json({ error: { message: 'Unknown programme type', code: 'NOT_FOUND' } })
      return
    }
    res.json({ data: { nextId: next } })
  })
)

/** The audit history of one certificate. */
certificatesRouter.get(
  '/admin/certificates/:id/history',
  admin,
  wrap(async (req, res) => {
    const id = String(req.params.id ?? '')
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: { message: 'Certificate not found', code: 'NOT_FOUND' } })
      return
    }
    const rows = await query<{ action: string; detail: unknown; created_at: Date; actor_email: string | null }>(
      `SELECT a.action, a.detail, a.created_at, u.email AS actor_email
         FROM cert_audit_log a LEFT JOIN users u ON u.id = a.actor_id
        WHERE a.cert_uuid = $1 ORDER BY a.created_at DESC LIMIT 200`,
      [id]
    )
    res.json({ data: rows.map((r) => ({ action: r.action, detail: r.detail, at: r.created_at, by: r.actor_email })) })
  })
)

// ===========================================================================
// Certificate templates, generation, download, distribution (phases 2-6)
// ===========================================================================

const uploadTemplate = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (['image/png', 'image/jpeg', 'application/pdf'].includes(file.mimetype)) cb(null, true)
    else cb(new Error('Template must be a PNG, JPG or PDF.'))
  },
}).single('file')

const runUpload = (req: Request, res: Response) =>
  new Promise<void>((resolve) => {
    uploadTemplate(req, res, (err: unknown) => {
      if (err) {
        res.status(400).json({ error: { message: err instanceof Error ? err.message : 'Upload failed', code: 'BAD_UPLOAD' } })
        return resolve()
      }
      resolve()
    })
  })

interface TemplateRow {
  id: string
  name: string
  program_type: string
  file_key: string
  file_type: 'image' | 'pdf'
  width: number
  height: number
  placeholders: Placeholder[]
  created_at: Date
  updated_at: Date
}
const TEMPLATE_COLUMNS = `id, name, program_type, file_key, file_type, width, height, placeholders, created_at, updated_at`
const toTemplate = (r: TemplateRow) => ({
  id: r.id,
  name: r.name,
  programType: r.program_type,
  fileType: r.file_type,
  width: Number(r.width),
  height: Number(r.height),
  placeholders: r.placeholders,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})

const placeholderSchema = z.object({
  field: z.enum(['name', 'program', 'course_code', 'program_date', 'certificate_id', 'issue_date', 'description']),
  xPct: z.number().min(0).max(1),
  yPct: z.number().min(0).max(1),
  sizePct: z.number().min(0.005).max(0.5),
  align: z.enum(['left', 'center', 'right']).default('center'),
  color: z.string().regex(/^#?[0-9a-fA-F]{6}$/).default('#111111'),
  bold: z.boolean().default(false),
  font: z.enum(['helvetica', 'montserrat']).default('helvetica'),
  fit: z.boolean().default(true),
  cover: z.boolean().default(false),
  coverColor: z.string().regex(/^#?[0-9a-fA-F]{6}$/).default('#000000'),
  coverPad: z.number().min(0).max(0.5).default(0),
  coverH: z.number().min(0).max(0.5).default(0),
  coverW: z.number().min(0).max(1).default(0),
  multiline: z.boolean().optional(),
  boxW: z.number().min(0).max(1).optional(),
  v: z.number().optional(),
})

// --- templates -------------------------------------------------------------

certificatesRouter.get(
  '/admin/certificate-templates',
  admin,
  wrap(async (_req, res) => {
    const rows = await query<TemplateRow>(`SELECT ${TEMPLATE_COLUMNS} FROM cert_templates ORDER BY created_at DESC`)
    res.json({ data: rows.map(toTemplate) })
  })
)

certificatesRouter.post(
  '/admin/certificate-templates',
  admin,
  wrap(async (req, res) => {
    await runUpload(req, res)
    if (res.headersSent) return
    const file = (req as Request & { file?: { buffer: Buffer; mimetype: string } }).file
    if (!file) {
      res.status(400).json({ error: { message: 'Choose a template file (PNG, JPG or PDF).', code: 'NO_FILE' } })
      return
    }
    const name = String((req.body?.name ?? '')).trim().slice(0, 100) || 'Template'
    const programType = String((req.body?.programType ?? '')).trim().toLowerCase().slice(0, 40)
    let info
    try {
      info = await measureTemplate(file.buffer)
    } catch {
      res.status(400).json({ error: { message: 'That file could not be read as a certificate template.', code: 'BAD_TEMPLATE' } })
      return
    }
    const id = randomUUID()
    const ext = file.mimetype === 'application/pdf' ? 'pdf' : file.mimetype === 'image/png' ? 'png' : 'jpg'
    const key = templateKey(id, ext)
    await putCertFile(key, file.buffer, file.mimetype)

    // Automatic field mapping: a text PDF keeps its placeholder words ("NAME",
    // "Certificate ID:", "Course Code:") as real text, so we read their
    // positions, sample the design's own colours, and build the field layout on
    // upload — no manual placement. Null (image template, or no markers) leaves
    // the layout empty so the admin can place fields in the fallback editor.
    let detected: Placeholder[] | null = null
    if (info.type === 'pdf') {
      try {
        detected = await detectPlaceholders(file.buffer)
      } catch (err) {
        console.error('[certificates] auto-mapping failed', err)
      }
    }

    const r = await queryOne<TemplateRow>(
      `INSERT INTO cert_templates (id, name, program_type, file_key, file_type, width, height, placeholders)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb) RETURNING ${TEMPLATE_COLUMNS}`,
      [id, name, programType, key, info.type, info.width, info.height, JSON.stringify(detected ?? [])]
    )
    res.status(201).json({ data: { ...toTemplate(r!), autoMapped: Boolean(detected), detectedFields: (detected ?? []).map((p) => p.field) } })
  })
)

certificatesRouter.get(
  '/admin/certificate-templates/:id/file',
  admin,
  wrap(async (req, res) => {
    const t = await queryOne<{ file_key: string; file_type: string }>(`SELECT file_key, file_type FROM cert_templates WHERE id = $1`, [String(req.params.id ?? '')])
    if (!t) {
      res.status(404).json({ error: { message: 'Template not found', code: 'NOT_FOUND' } })
      return
    }
    const bytes = await getCertFile(t.file_key)
    if (!bytes) {
      res.status(404).json({ error: { message: 'Template file missing', code: 'NOT_FOUND' } })
      return
    }
    res.setHeader('Content-Type', t.file_type === 'pdf' ? 'application/pdf' : t.file_key.endsWith('.png') ? 'image/png' : 'image/jpeg')
    res.setHeader('Cache-Control', 'private, max-age=300')
    res.send(bytes)
  })
)

/** Re-run automatic field mapping on a stored template (PDF only) and save the result. */
certificatesRouter.post(
  '/admin/certificate-templates/:id/auto-map',
  admin,
  wrap(async (req, res) => {
    const id = String(req.params.id ?? '')
    const t = /^[0-9a-f-]{36}$/i.test(id) ? await queryOne<TemplateRow>(`SELECT ${TEMPLATE_COLUMNS} FROM cert_templates WHERE id = $1`, [id]) : null
    if (!t) {
      res.status(404).json({ error: { message: 'Template not found', code: 'NOT_FOUND' } })
      return
    }
    if (t.file_type !== 'pdf') {
      res.status(422).json({ error: { message: 'Automatic mapping needs a PDF template with real text. Place the fields by hand for an image template.', code: 'NOT_PDF' } })
      return
    }
    const bytes = await getCertFile(t.file_key)
    if (!bytes) {
      res.status(404).json({ error: { message: 'Template file missing', code: 'NOT_FOUND' } })
      return
    }
    let detected: Placeholder[] | null = null
    try {
      detected = await detectPlaceholders(Buffer.from(bytes))
    } catch (err) {
      console.error('[certificates] auto-mapping failed', err)
      if (err instanceof Error && err.message === 'POPPLER_MISSING') {
        res.status(500).json({ error: { message: 'The server can’t read PDFs — the poppler tools (pdftotext) are not installed in this backend build. Redeploy the backend with poppler-utils.', code: 'POPPLER_MISSING' } })
        return
      }
    }
    if (!detected) {
      res.status(422).json({ error: { message: 'No text labels were found in this PDF. It was likely exported as an image — in Canva use Share → Download → PDF Standard (not an image), so the words NAME / Certificate ID: stay as real text, then re-upload.', code: 'NO_MARKERS' } })
      return
    }
    const r = await queryOne<TemplateRow>(
      `UPDATE cert_templates SET placeholders = $2::jsonb, updated_at = now() WHERE id = $1 RETURNING ${TEMPLATE_COLUMNS}`,
      [id, JSON.stringify(detected)]
    )
    res.json({ data: { ...toTemplate(r!), autoMapped: true, detectedFields: detected.map((p) => p.field) } })
  })
)

const SAMPLE_VALUES = {
  name: 'Asha Rao',
  program: 'First Principles Workshop',
  course_code: 'FSF0101',
  program_date: '10 December 2026',
  certificate_id: 'EDW-2026-0001',
  issue_date: '12 December 2026',
  // Empty so a template preview shows its own baked paragraph; a real description
  // is drawn only when one is entered at generation time.
  description: '',
}

/** Render this template with sample details (and the placements being edited) so the admin can check the layout. Nothing is saved. */
certificatesRouter.post(
  '/admin/certificate-templates/:id/preview',
  admin,
  wrap(async (req, res) => {
    const id = String(req.params.id ?? '')
    const t = /^[0-9a-f-]{36}$/i.test(id) ? await queryOne<TemplateRow>(`SELECT ${TEMPLATE_COLUMNS} FROM cert_templates WHERE id = $1`, [id]) : null
    if (!t) {
      res.status(404).json({ error: { message: 'Template not found', code: 'NOT_FOUND' } })
      return
    }
    const parsed = z
      .object({
        placeholders: z.array(placeholderSchema).max(10).optional(),
        description: z.string().trim().max(2000).optional(),
        nameScale: z.number().min(0.3).max(1.5).optional(),
        // The wizard's own choices, so the preview shows the real dates/course.
        issuedOn: z.string().max(20).optional(),
        programDate: z.string().max(20).optional(),
        courseName: z.string().trim().max(160).optional(),
        courseCode: z.string().trim().max(40).optional(),
      })
      .safeParse(req.body ?? {})
    if (!parsed.success) return validationError(res, parsed.error)
    const bytes = await getCertFile(t.file_key)
    if (!bytes) {
      res.status(404).json({ error: { message: 'Template file missing', code: 'NOT_FOUND' } })
      return
    }
    // Preview the real placements: when none are being edited and the stored ones
    // are missing or stale, re-map the PDF now (and save) so the preview matches
    // what generation will produce.
    let placeholders = parsed.data.placeholders ?? t.placeholders
    if (!parsed.data.placeholders && t.file_type === 'pdf' && needsRemap(placeholders)) {
      try {
        const detected = await detectPlaceholders(Buffer.from(bytes))
        if (detected && detected.length) {
          placeholders = detected
          await query(`UPDATE cert_templates SET placeholders = $2::jsonb, updated_at = now() WHERE id = $1`, [t.id, JSON.stringify(detected)])
        }
      } catch (err) {
        console.error('[certificates] auto-map on preview failed', err)
      }
    }
    const d = parsed.data
    const iso = (x?: string) => (x ? parseDate(x) : null)
    const issued = iso(d.issuedOn)
    const pdate = iso(d.programDate)
    const values = {
      ...SAMPLE_VALUES,
      ...(d.description != null ? { description: d.description.trim() } : {}),
      ...(issued ? { issue_date: formatNiceDate(issued) } : {}),
      ...(pdate ? { program_date: formatNiceDate(pdate) } : {}),
      ...(d.courseName ? { program: d.courseName } : {}),
      ...(d.courseCode ? { course_code: d.courseCode.toUpperCase() } : {}),
    }
    const pdf = await renderCertificate({ template: { bytes, type: t.file_type }, placeholders, values, nameScale: parsed.data.nameScale })
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Cache-Control', 'no-store')
    res.send(Buffer.from(pdf))
  })
)

const templatePatch = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  programType: z.string().trim().toLowerCase().max(40).optional(),
  placeholders: z.array(placeholderSchema).max(10).optional(),
})

certificatesRouter.put(
  '/admin/certificate-templates/:id',
  admin,
  wrap(async (req, res) => {
    const id = String(req.params.id ?? '')
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(404).json({ error: { message: 'Template not found', code: 'NOT_FOUND' } })
      return
    }
    const parsed = templatePatch.safeParse(req.body ?? {})
    if (!parsed.success) return validationError(res, parsed.error)
    const d = parsed.data
    const sets: string[] = []
    const params: SqlParam[] = []
    if (d.name !== undefined) (params.push(d.name), sets.push(`name = $${params.length}`))
    if (d.programType !== undefined) (params.push(d.programType), sets.push(`program_type = $${params.length}`))
    if (d.placeholders !== undefined) (params.push(JSON.stringify(d.placeholders)), sets.push(`placeholders = $${params.length}::jsonb`))
    if (!sets.length) {
      res.status(422).json({ error: { message: 'Nothing to change', code: 'VALIDATION' } })
      return
    }
    params.push(id)
    const r = await queryOne<TemplateRow>(`UPDATE cert_templates SET ${sets.join(', ')}, updated_at = now() WHERE id = $${params.length} RETURNING ${TEMPLATE_COLUMNS}`, params)
    if (!r) {
      res.status(404).json({ error: { message: 'Template not found', code: 'NOT_FOUND' } })
      return
    }
    res.json({ data: toTemplate(r) })
  })
)

certificatesRouter.delete(
  '/admin/certificate-templates/:id',
  admin,
  wrap(async (req, res) => {
    const id = String(req.params.id ?? '')
    const t = /^[0-9a-f-]{36}$/i.test(id) ? await queryOne<{ file_key: string }>(`DELETE FROM cert_templates WHERE id = $1 RETURNING file_key`, [id]) : null
    if (!t) {
      res.status(404).json({ error: { message: 'Template not found', code: 'NOT_FOUND' } })
      return
    }
    await deleteCertFile(t.file_key)
    res.json({ data: { deleted: true } })
  })
)

// --- generation ------------------------------------------------------------

const certValues = (c: Row) => ({
  name: c.holder_name,
  program: c.course_name,
  course_code: c.course_code,
  program_date: c.program_date ? formatNiceDate(c.program_date) : '',
  certificate_id: c.certificate_id,
  issue_date: c.issued_on ? formatNiceDate(c.issued_on) : '',
  description: c.description ?? '',
})

function formatNiceDate(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number)
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
  return `${d} ${months[(m ?? 1) - 1]} ${y}`
}

// Fields the current automatic mapping produces from a PDF's text layer.
const AUTO_FIELDS = new Set<Placeholder['field']>(['name', 'certificate_id', 'course_code', 'program_date', 'issue_date', 'description'])

/**
 * Do a PDF template's stored placeholders need re-mapping? True when they are
 * empty, or were produced by an older build: any field the current detector never
 * makes (e.g. `program` drawn over the paragraph), or a name placeholder without
 * the cover width that hides the baked "NAME" in full. Fresh auto-mapped sets pass.
 */
function needsRemap(placeholders: Placeholder[] | null | undefined): boolean {
  if (!placeholders || placeholders.length === 0) return true
  if (placeholders.some((p) => !AUTO_FIELDS.has(p.field))) return true
  // Mapped by an older build (before the size fix): re-map with the current detector.
  if (placeholders.some((p) => (p.v ?? 0) < MAP_VERSION)) return true
  const name = placeholders.find((p) => p.field === 'name')
  if (name && !((name.coverW ?? 0) > 0)) return true
  // Footer values (Certificate ID, Course Code, dates) must match: an older build
  // sized each from its own label and could leave them in different fonts/sizes.
  const footers = placeholders.filter((p) => p.field === 'certificate_id' || p.field === 'course_code' || p.field === 'program_date' || p.field === 'issue_date')
  if (footers.length >= 2) {
    const sizes = footers.map((p) => p.sizePct || 0)
    if (Math.max(...sizes) - Math.min(...sizes) > 0.0015) return true
    if (new Set(footers.map((p) => p.font || '')).size > 1) return true
  }
  return false
}

async function templateInput(templateId: string | null): Promise<{ bytes: Buffer; type: 'image' | 'pdf'; placeholders: Placeholder[]; templateId: string | null }> {
  if (templateId) {
    const t = await queryOne<TemplateRow>(`SELECT ${TEMPLATE_COLUMNS} FROM cert_templates WHERE id = $1`, [templateId])
    if (t) {
      const bytes = await getCertFile(t.file_key)
      if (bytes) {
        let placeholders = t.placeholders
        // Self-heal: a PDF template whose fields are missing or were mapped by an
        // older build (stale — e.g. a `program` field over the paragraph, or a name
        // without the cover-width that hides the baked "NAME") is re-mapped now, on
        // first use, and the result saved — so certificates come out right without a
        // manual re-upload. Fresh auto-mapped placeholders are left untouched.
        if (t.file_type === 'pdf' && needsRemap(placeholders)) {
          try {
            const detected = await detectPlaceholders(Buffer.from(bytes))
            if (detected && detected.length) {
              placeholders = detected
              await query(`UPDATE cert_templates SET placeholders = $2::jsonb, updated_at = now() WHERE id = $1`, [t.id, JSON.stringify(detected)])
            }
          } catch (err) {
            console.error('[certificates] auto-map on generate failed', err)
          }
        }
        return { bytes, type: t.file_type, placeholders, templateId: t.id }
      }
    }
  }
  // No template chosen (or missing file): a plain bordered certificate with sensible default spots.
  const blank = await blankTemplate()
  const placeholders: Placeholder[] = [
    { field: 'name', xPct: 0.5, yPct: 0.42, sizePct: 0.06, align: 'center', color: '#111111', bold: true },
    { field: 'program', xPct: 0.5, yPct: 0.56, sizePct: 0.035, align: 'center', color: '#333333', bold: false },
    { field: 'certificate_id', xPct: 0.5, yPct: 0.86, sizePct: 0.022, align: 'center', color: '#777777', bold: false },
  ]
  return { bytes: blank.bytes, type: blank.type, placeholders, templateId: null }
}

async function generateOne(cert: Row, templateId: string | null): Promise<Row> {
  const t = await templateInput(templateId)
  const pdf = await renderCertificate({
    template: { bytes: t.bytes, type: t.type },
    placeholders: t.placeholders,
    values: certValues(cert),
    revoked: false,
    nameScale: cert.name_scale && cert.name_scale > 0 ? cert.name_scale : undefined,
  })
  const key = certPdfKey(cert.id)
  await putCertFile(key, Buffer.from(pdf), 'application/pdf')
  const updated = await queryOne<Row>(
    `UPDATE certificates
        SET pdf_key = $2, file_status = 'generated', template_id = $3,
            download_token = COALESCE(download_token, $4), updated_at = now()
      WHERE id = $1 RETURNING ${COLUMNS}`,
    [cert.id, key, t.templateId, downloadToken()]
  )
  return updated!
}

certificatesRouter.post(
  '/admin/certificates/:id/generate',
  admin,
  wrap(async (req, res) => {
    const id = String(req.params.id ?? '')
    const cert = /^[0-9a-f-]{36}$/i.test(id) ? await queryOne<Row>(`SELECT ${COLUMNS} FROM certificates WHERE id = $1`, [id]) : null
    if (!cert) {
      res.status(404).json({ error: { message: 'Certificate not found', code: 'NOT_FOUND' } })
      return
    }
    const templateId = typeof req.body?.templateId === 'string' && /^[0-9a-f-]{36}$/i.test(req.body.templateId) ? req.body.templateId : null
    const updated = await generateOne(cert, templateId)
    await audit(req, 'generated', cert.id, cert.certificate_id, { templateId })
    res.json({ data: toAdmin(updated) })
  })
)

/** Render one certificate on the fly to check it, WITHOUT saving or publishing anything. */
certificatesRouter.get(
  '/admin/certificates/:id/preview',
  admin,
  wrap(async (req, res) => {
    const id = String(req.params.id ?? '')
    const cert = /^[0-9a-f-]{36}$/i.test(id) ? await queryOne<Row>(`SELECT ${COLUMNS} FROM certificates WHERE id = $1`, [id]) : null
    if (!cert) {
      res.status(404).json({ error: { message: 'Certificate not found', code: 'NOT_FOUND' } })
      return
    }
    const templateId = typeof req.query.templateId === 'string' && /^[0-9a-f-]{36}$/i.test(req.query.templateId) ? req.query.templateId : null
    const t = await templateInput(templateId)
    const pdf = await renderCertificate({
      template: { bytes: t.bytes, type: t.type },
      placeholders: t.placeholders,
      values: certValues(cert),
      nameScale: cert.name_scale && cert.name_scale > 0 ? cert.name_scale : undefined,
    })
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `inline; filename="preview-${cert.certificate_id}.pdf"`)
    res.setHeader('Cache-Control', 'no-store')
    res.send(Buffer.from(pdf))
  })
)

const idsSchema = z.object({
  ids: z.array(z.string().regex(/^[0-9a-f-]{36}$/i)).min(1).max(5000),
  templateId: z.string().regex(/^[0-9a-f-]{36}$/i).optional(),
})

certificatesRouter.post(
  '/admin/certificates/generate-batch',
  admin,
  wrap(async (req, res) => {
    const parsed = idsSchema.safeParse(req.body ?? {})
    if (!parsed.success) return validationError(res, parsed.error)
    const templateId = parsed.data.templateId ?? null
    let done = 0
    const errors: string[] = []
    for (const id of parsed.data.ids) {
      const cert = await queryOne<Row>(`SELECT ${COLUMNS} FROM certificates WHERE id = $1`, [id])
      if (!cert) continue
      try {
        await generateOne(cert, templateId)
        done++
      } catch (err) {
        errors.push(`${cert.certificate_id}: ${err instanceof Error ? err.message : 'failed'}`)
      }
    }
    await audit(req, 'generated', null, null, { count: done, templateId })
    res.json({ data: { generated: done, errorCount: errors.length, errors: errors.slice(0, 20) } })
  })
)

/**
 * Generate certificates for everyone matching the current admin filter (course,
 * status, search). By default only the ones that don't have a PDF yet; pass
 * regenerate to redo them all. One click to make a whole course's certificates.
 */
certificatesRouter.post(
  '/admin/certificates/generate-matching',
  admin,
  wrap(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const templateId = typeof body.templateId === 'string' && /^[0-9a-f-]{36}$/i.test(body.templateId) ? body.templateId : null
    const regenerate = body.regenerate === true
    const q = String(body.q ?? '').trim()
    const status = String(body.status ?? '')
    const course = String(body.course ?? '').trim().toUpperCase()

    const where: string[] = []
    const params: SqlParam[] = []
    if (!regenerate) where.push(`file_status = 'none'`)
    if (q) {
      params.push(`%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`, `%${normaliseId(q).replace(/[\\%_]/g, (c) => '\\' + c)}%`)
      where.push(`(certificate_id LIKE $${params.length} OR holder_name ILIKE $${params.length - 1} OR course_name ILIKE $${params.length - 1} OR course_code ILIKE $${params.length - 1})`)
    }
    if (status === 'valid' || status === 'revoked') {
      params.push(status)
      where.push(`status = $${params.length}`)
    }
    if (course) {
      params.push(course)
      where.push(`course_code = $${params.length}`)
    }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const rows = await query<Row>(`SELECT ${COLUMNS} FROM certificates ${w} ORDER BY created_at LIMIT 5000`, params)

    let done = 0
    const errors: string[] = []
    for (const cert of rows) {
      try {
        await generateOne(cert, templateId)
        done++
      } catch (err) {
        errors.push(`${cert.certificate_id}: ${err instanceof Error ? err.message : 'failed'}`)
      }
    }
    await audit(req, 'generated', null, null, { count: done, templateId, matching: true })
    res.json({ data: { generated: done, matched: rows.length, errorCount: errors.length, errors: errors.slice(0, 20) } })
  })
)

/**
 * Bulk Certificate Generation (the structured wizard).
 *
 * One call does the whole job: for a chosen template, course name, a base
 * certificate ID and the two dates, it reads a list of participants (name +
 * optional email), gives each a unique certificate ID derived from the base,
 * creates the record, and generates its PDF — all in one step. Duplicate names
 * within the upload are collapsed, so the same list never makes two certificates
 * for one person.
 */
const bulkGenSchema = z.object({
  templateId: z.string().regex(/^[0-9a-f-]{36}$/i).optional(),
  courseName: z.string().trim().min(1, 'Course name is required.').max(160),
  courseCode: z.string().trim().max(40).optional().default(''),
  // A saved certificate-ID format (preferred — gives sequential IDs) …
  programType: z.string().trim().toLowerCase().max(40).optional().default(''),
  // … or a manual base certificate ID, kept as a fallback.
  certificateId: z.string().trim().max(50).optional().default(''),
  // The editable body/description drawn over the template's baked paragraph.
  description: z.string().trim().max(2000).optional().default(''),
  // Scale the (often very large) baked name. 1 = as mapped from the template.
  nameScale: z.number().min(0.3).max(1.5).optional().default(1),
  // After generating, publish each certificate and email the participant their
  // private download link (only those with an email address).
  sendEmail: z.boolean().optional().default(false),
  attachPdf: z.boolean().optional().default(false),
  issuedOn: z.string().optional().default(''),
  programDate: z.string().optional().default(''),
  participants: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(120),
        email: z.string().trim().max(160).optional().default(''),
      })
    )
    .min(1, 'Upload at least one participant name.')
    .max(5000, 'Up to 5,000 participants at a time.'),
})

certificatesRouter.post(
  '/admin/certificates/bulk-generate',
  admin,
  wrap(async (req, res) => {
    const parsed = bulkGenSchema.safeParse(req.body ?? {})
    if (!parsed.success) return validationError(res, parsed.error)
    const d = parsed.data
    const issued = parseDate(d.issuedOn)
    const pdate = parseDate(d.programDate)
    if (!issued) {
      res.status(422).json({ error: { message: 'Issued date is required. Use 12-03-2025 or 2025-03-12.', code: 'VALIDATION', errors: { issuedOn: 'Required.' } } })
      return
    }
    if (!pdate) {
      res.status(422).json({ error: { message: 'Programme date is required. Use 12-03-2025 or 2025-03-12.', code: 'VALIDATION', errors: { programDate: 'Required.' } } })
      return
    }

    // Certificate IDs come from a saved format (sequential, +1 each) when a
    // programme type is chosen, otherwise from a manual base ID.
    const useFormat = Boolean(d.programType)
    let base = ''
    if (useFormat) {
      if ((await previewCertificateId(d.programType)) === null) {
        res.status(422).json({ error: { message: 'Certificate ID format not found. Pick one from the list.', code: 'VALIDATION', errors: { programType: 'Unknown format.' } } })
        return
      }
    } else {
      base = normaliseId(d.certificateId)
      if (!d.certificateId || !ID_RE.test(`${base}-0001`)) {
        res.status(422).json({ error: { message: 'Choose a certificate ID format, or enter a valid base certificate ID (letters and numbers, - / _ allowed).', code: 'VALIDATION', errors: { certificateId: 'Choose a format or enter a base ID.' } } })
        return
      }
    }

    const templateId = d.templateId && /^[0-9a-f-]{36}$/i.test(d.templateId) ? d.templateId : null
    const courseName = d.courseName.trim().replace(/\s+/g, ' ')
    const courseCode = (d.courseCode || courseName).trim().slice(0, 40)
    const description = d.description.trim()

    // One certificate per distinct name (no duplicates from the same upload).
    const seen = new Set<string>()
    const people = d.participants.filter((p) => {
      const k = p.name.trim().toLowerCase()
      if (!k || seen.has(k)) return false
      seen.add(k)
      return true
    })

    // One ID per participant: the format's running serial, or base-0001, -0002…
    let nextId: () => Promise<string | null>
    if (useFormat) {
      nextId = () => nextCertificateId(d.programType)
    } else {
      const existing = await query<{ certificate_id: string }>(
        `SELECT certificate_id FROM certificates WHERE certificate_id LIKE $1`,
        [base.replace(/[\\%_]/g, (c) => '\\' + c) + '-%']
      )
      const used = new Set(existing.map((r) => r.certificate_id))
      let seq = 1
      nextId = async () => {
        let id: string
        do {
          id = `${base}-${String(seq).padStart(4, '0')}`
          seq++
        } while (used.has(id))
        used.add(id)
        return id
      }
    }

    let generated = 0
    let emailed = 0
    let noEmail = 0
    const errors: string[] = []
    for (const p of people) {
      const certId = await nextId()
      if (!certId) {
        errors.push(`${p.name}: couldn't allocate a certificate ID`)
        continue
      }
      try {
        const r = await queryOne<Row>(
          `INSERT INTO certificates (certificate_id, holder_name, participant_email, description, name_scale, course_code, course_name, issued_on, program_date, template_id, program_type)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9::date, $10, $11)
           ON CONFLICT (certificate_id) DO NOTHING RETURNING ${COLUMNS}`,
          [certId, p.name.trim(), p.email.trim().toLowerCase(), description || null, d.nameScale, courseCode, courseName, issued, pdate, templateId, useFormat ? d.programType : null]
        )
        if (!r) {
          errors.push(`${certId}: already exists`)
          continue
        }
        const g = await generateOne(r, templateId)
        generated++
        if (d.sendEmail) {
          if (!g.participant_email) noEmail++
          else {
            const full = await queryOne<Row & { pdf_key: string | null; download_token: string | null }>(`SELECT ${CERT_FULL} FROM certificates WHERE id = $1`, [g.id])
            const problem = full ? await emailCert(full, { attach: d.attachPdf }) : 'Certificate missing.'
            if (problem) errors.push(`${g.certificate_id}: email not sent — ${problem}`)
            else emailed++
          }
        }
      } catch (err) {
        errors.push(`${p.name}: ${err instanceof Error ? err.message : 'failed'}`)
      }
    }
    await audit(req, 'generated', null, null, { bulk: true, count: generated, templateId, courseName, programType: d.programType || null, emailed })
    if (emailed) processOutbox().catch(() => {})
    res.json({ data: { generated, emailed, noEmail, total: people.length, duplicatesSkipped: d.participants.length - people.length, errorCount: errors.length, errors: errors.slice(0, 20) } })
  })
)

// --- download (admin) ------------------------------------------------------

async function streamCertPdf(res: Response, cert: { id: string; certificate_id: string; pdf_key: string | null; status?: string }, revoked = false): Promise<boolean> {
  if (!cert.pdf_key) return false
  const bytes = await getCertFile(cert.pdf_key)
  if (!bytes) return false
  const out = revoked ? Buffer.from(await stampRevoked(bytes)) : bytes
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `inline; filename="${cert.certificate_id}.pdf"`)
  res.send(out)
  return true
}

certificatesRouter.get(
  '/admin/certificates/:id/pdf',
  admin,
  wrap(async (req, res) => {
    const id = String(req.params.id ?? '')
    const cert = /^[0-9a-f-]{36}$/i.test(id) ? await queryOne<Row & { pdf_key: string | null }>(`SELECT ${COLUMNS}, pdf_key FROM certificates WHERE id = $1`, [id]) : null
    if (!cert || !(await streamCertPdf(res, cert, cert.status === 'revoked'))) {
      if (!res.headersSent) res.status(404).json({ error: { message: 'No certificate file. Generate it first.', code: 'NOT_GENERATED' } })
    }
  })
)

certificatesRouter.post(
  '/admin/certificates/download-zip',
  admin,
  wrap(async (req, res) => {
    const parsed = z.object({ ids: z.array(z.string().regex(/^[0-9a-f-]{36}$/i)).min(1).max(5000) }).safeParse(req.body ?? {})
    if (!parsed.success) return validationError(res, parsed.error)
    const rows = await query<{ certificate_id: string; pdf_key: string | null }>(
      `SELECT certificate_id, pdf_key FROM certificates WHERE id = ANY($1::uuid[]) AND file_status = 'generated'`,
      [parsed.data.ids]
    )
    if (rows.length === 0) {
      res.status(404).json({ error: { message: 'None of these are generated yet.', code: 'NOT_GENERATED' } })
      return
    }
    res.setHeader('Content-Type', 'application/zip')
    res.setHeader('Content-Disposition', `attachment; filename="certificates.zip"`)
    const zip = new ZipArchive({ zlib: { level: 6 } })
    zip.on('error', (err: Error) => {
      console.error('[certificates] zip error', err)
      if (!res.headersSent) res.status(500).end()
    })
    zip.pipe(res)
    for (const r of rows) {
      if (!r.pdf_key) continue
      const bytes = await getCertFile(r.pdf_key)
      if (bytes) zip.append(bytes, { name: `${r.certificate_id}.pdf` })
    }
    await zip.finalize()
  })
)

// --- email distribution ----------------------------------------------------

const emailSchema = z.object({
  attach: z.boolean().default(false),
  subject: z.string().trim().max(200).optional(),
  body: z.string().trim().max(4000).optional(),
})

function certDownloadUrl(token: string): string {
  return `${config.SITE_URL.replace(/\/+$/, '')}/certificate?c=${encodeURIComponent(token)}`
}

async function emailCert(cert: Row & { pdf_key: string | null; download_token: string | null }, opts: { attach: boolean; subject?: string; body?: string }): Promise<string | null> {
  if (!cert.participant_email) return 'No email address on this certificate.'
  if (cert.file_status !== 'generated' || !cert.download_token) return 'Generate the certificate first.'
  const mail = certificateEmail({
    name: cert.holder_name,
    programme: cert.course_name,
    certificateId: cert.certificate_id,
    downloadUrl: certDownloadUrl(cert.download_token),
    attached: opts.attach,
    subjectTemplate: opts.subject,
    bodyTemplate: opts.body,
  })
  // The magic link only opens a published certificate — emailing it makes it live,
  // otherwise the participant would get a link that says "not available".
  if (!cert.published) await query(`UPDATE certificates SET published = true, updated_at = now() WHERE id = $1`, [cert.id])
  const attachment = opts.attach && cert.pdf_key ? { key: cert.pdf_key, name: `${cert.certificate_id}.pdf` } : undefined
  await queueCertificateEmail(cert.id, cert.participant_email, mail, attachment)
  return null
}

const CERT_FULL = `${COLUMNS}, pdf_key, download_token`

certificatesRouter.post(
  '/admin/certificates/:id/email',
  admin,
  wrap(async (req, res) => {
    const id = String(req.params.id ?? '')
    const parsed = emailSchema.safeParse(req.body ?? {})
    if (!parsed.success) return validationError(res, parsed.error)
    const cert = /^[0-9a-f-]{36}$/i.test(id) ? await queryOne<Row & { pdf_key: string | null; download_token: string | null }>(`SELECT ${CERT_FULL} FROM certificates WHERE id = $1`, [id]) : null
    if (!cert) {
      res.status(404).json({ error: { message: 'Certificate not found', code: 'NOT_FOUND' } })
      return
    }
    const problem = await emailCert(cert, parsed.data)
    if (problem) {
      res.status(422).json({ error: { message: problem, code: 'CANNOT_EMAIL' } })
      return
    }
    await audit(req, 'emailed', cert.id, cert.certificate_id, { to: cert.participant_email, attach: parsed.data.attach })
    processOutbox().catch(() => {})
    res.json({ data: { queued: true } })
  })
)

certificatesRouter.post(
  '/admin/certificates/email-batch',
  admin,
  wrap(async (req, res) => {
    const parsed = z
      .object({ ids: z.array(z.string().regex(/^[0-9a-f-]{36}$/i)).min(1).max(5000), attach: z.boolean().default(false), subject: z.string().trim().max(200).optional(), body: z.string().trim().max(4000).optional() })
      .safeParse(req.body ?? {})
    if (!parsed.success) return validationError(res, parsed.error)
    let queued = 0
    const skipped: string[] = []
    for (const id of parsed.data.ids) {
      const cert = await queryOne<Row & { pdf_key: string | null; download_token: string | null }>(`SELECT ${CERT_FULL} FROM certificates WHERE id = $1`, [id])
      if (!cert) continue
      const problem = await emailCert(cert, { attach: parsed.data.attach, subject: parsed.data.subject, body: parsed.data.body })
      if (problem) skipped.push(`${cert.certificate_id}: ${problem}`)
      else queued++
    }
    await audit(req, 'emailed', null, null, { count: queued })
    processOutbox().catch(() => {})
    res.json({ data: { queued, skippedCount: skipped.length, skipped: skipped.slice(0, 20) } })
  })
)

// --- dashboard metrics -----------------------------------------------------

certificatesRouter.get(
  '/admin/certificates/dashboard',
  admin,
  wrap(async (_req, res) => {
    const s = await queryOne<Record<string, number>>(
      `SELECT
         count(*)::int AS total,
         count(*) FILTER (WHERE status = 'valid')::int AS valid,
         count(*) FILTER (WHERE status = 'revoked')::int AS revoked,
         count(*) FILTER (WHERE file_status = 'generated')::int AS generated,
         count(*) FILTER (WHERE published)::int AS published,
         count(*) FILTER (WHERE email_status = 'sent')::int AS emails_sent,
         count(*) FILTER (WHERE email_status = 'pending')::int AS emails_pending,
         count(*) FILTER (WHERE email_status = 'failed')::int AS emails_failed,
         coalesce(sum(verify_count), 0)::int AS checks
       FROM certificates`
    )
    const templates = await queryOne<{ n: number }>(`SELECT count(*)::int AS n FROM cert_templates`)
    res.json({ data: { ...s, templates: templates?.n ?? 0 } })
  })
)

/**
 * Per-course breakdown: one row per course/webinar with the full counts, so the
 * admin can pick a course and see exactly how many certificates were generated,
 * published, revoked, still valid, emailed, and how many times each was checked.
 */
certificatesRouter.get(
  '/admin/certificates/insights',
  admin,
  wrap(async (_req, res) => {
    const rows = await query<{
      course: string
      code: string
      total: number
      valid: number
      revoked: number
      generated: number
      published: number
      emailed: number
      emails_pending: number
      emails_failed: number
      verifications: number
      checked: number
      last_issued: string | null
    }>(
      `SELECT
         COALESCE(NULLIF(course_name, ''), NULLIF(course_code, ''), 'Unspecified') AS course,
         COALESCE(mode() WITHIN GROUP (ORDER BY NULLIF(course_code, '')), '') AS code,
         count(*)::int AS total,
         count(*) FILTER (WHERE status = 'valid')::int AS valid,
         count(*) FILTER (WHERE status = 'revoked')::int AS revoked,
         count(*) FILTER (WHERE file_status = 'generated')::int AS generated,
         count(*) FILTER (WHERE published)::int AS published,
         count(*) FILTER (WHERE email_status = 'sent')::int AS emailed,
         count(*) FILTER (WHERE email_status = 'pending')::int AS emails_pending,
         count(*) FILTER (WHERE email_status = 'failed')::int AS emails_failed,
         coalesce(sum(verify_count), 0)::int AS verifications,
         count(*) FILTER (WHERE verify_count > 0)::int AS checked,
         to_char(max(issued_on), 'YYYY-MM-DD') AS last_issued
       FROM certificates
       GROUP BY COALESCE(NULLIF(course_name, ''), NULLIF(course_code, ''), 'Unspecified')
       ORDER BY count(*) DESC, course`
    )
    res.json({
      data: rows.map((r) => ({
        course: r.course,
        code: r.code,
        total: r.total,
        valid: r.valid,
        revoked: r.revoked,
        generated: r.generated,
        notGenerated: r.total - r.generated,
        published: r.published,
        emailed: r.emailed,
        emailsPending: r.emails_pending,
        emailsFailed: r.emails_failed,
        verifications: r.verifications,
        checked: r.checked,
        lastIssued: r.last_issued,
      })),
    })
  })
)

// --- public magic link -----------------------------------------------------

certificatesRouter.get(
  '/certificates/download/:token',
  wrap(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    const token = String(req.params.token ?? '')
    if (!token || token.length < 10) {
      res.status(404).json({ error: { message: 'Not found', code: 'NOT_FOUND' } })
      return
    }
    const cert = await queryOne<{ id: string; certificate_id: string; pdf_key: string | null; status: string; published: boolean }>(
      `SELECT id, certificate_id, pdf_key, status, published FROM certificates WHERE download_token = $1`,
      [token]
    )
    if (!cert || !cert.published || !cert.pdf_key) {
      res.status(404).json({ error: { message: 'This certificate link is not available.', code: 'NOT_FOUND' } })
      return
    }
    const ok = await streamCertPdf(res, cert, cert.status === 'revoked')
    if (!ok && !res.headersSent) res.status(404).json({ error: { message: 'Certificate file missing.', code: 'NOT_FOUND' } })
  })
)
