import { Router, type NextFunction, type Request, type Response } from 'express'
import rateLimit from 'express-rate-limit'
import { z } from 'zod'
import { config } from '../config.js'
import { query, queryOne, type SqlParam } from '../db/pool.js'
import { requireRole } from '../middleware/auth.js'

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
  course_code: string
  course_name: string
  issued_on: string | null
  status: 'valid' | 'revoked'
  verify_count: number
  last_verified_at: Date | null
  created_at: Date
  updated_at: Date
}

const COLUMNS = `id, certificate_id, holder_name, course_code, course_name, to_char(issued_on, 'YYYY-MM-DD') AS issued_on,
  status, verify_count, last_verified_at, created_at, updated_at`

const toAdmin = (r: Row) => ({
  id: r.id,
  certificateId: r.certificate_id,
  name: r.holder_name,
  courseCode: r.course_code,
  courseName: r.course_name,
  issuedOn: r.issued_on,
  status: r.status,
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

certificatesRouter.post(
  '/admin/certificates',
  admin,
  wrap(async (req, res) => {
    const parsed = certificateInput.safeParse(req.body ?? {})
    if (!parsed.success) return validationError(res, parsed.error)
    const c = parsed.data
    const r = await queryOne<Row>(
      `INSERT INTO certificates (certificate_id, holder_name, course_code, course_name, issued_on, status)
       VALUES ($1, $2, $3, $4, NULLIF($5, '')::date, $6)
       ON CONFLICT (certificate_id) DO NOTHING
       RETURNING ${COLUMNS}`,
      [c.certificateId, c.name, c.courseCode, c.courseName, c.issuedOn, c.status]
    )
    if (!r) {
      res.status(409).json({ error: { message: `${c.certificateId} is already added.`, code: 'DUPLICATE' } })
      return
    }
    res.status(201).json({ data: toAdmin(r) })
  })
)

const importSchema = z.object({
  rows: z.array(z.record(z.string(), z.unknown())).min(1, 'The file has no rows.').max(10000, 'Upload at most 10,000 rows at a time.'),
  /** What to do with an ID that is already there. */
  existing: z.enum(['skip', 'update']).default('skip'),
})

certificatesRouter.post(
  '/admin/certificates/import',
  admin,
  wrap(async (req, res) => {
    const parsed = importSchema.safeParse(req.body ?? {})
    if (!parsed.success) return validationError(res, parsed.error)

    const errors: { row: number; certificateId: string; message: string }[] = []
    const byId = new Map<string, CertificateInput>()
    let repeated = 0
    parsed.data.rows.forEach((raw, i) => {
      const str = (v: unknown) => (v === null || v === undefined ? '' : String(v))
      const c = certificateInput.safeParse({
        certificateId: str(raw.certificateId),
        name: str(raw.name),
        courseCode: str(raw.courseCode),
        courseName: str(raw.courseName),
        issuedOn: str(raw.issuedOn),
      })
      if (!c.success) {
        errors.push({ row: i + 1, certificateId: str(raw.certificateId), message: c.error.issues[0]?.message ?? 'Invalid row' })
        return
      }
      // The same ID twice in one file: the first row wins, later ones only fill its blanks.
      const first = byId.get(c.data.certificateId)
      if (first) {
        repeated++
        for (const k of ['name', 'courseCode', 'courseName', 'issuedOn'] as const) if (!first[k]) first[k] = c.data[k]
        return
      }
      byId.set(c.data.certificateId, c.data)
    })

    const list = [...byId.values()]
    let added = 0
    let updated = 0
    if (list.length) {
      const cols = {
        id: list.map((c) => c.certificateId),
        name: list.map((c) => c.name),
        code: list.map((c) => c.courseCode),
        course: list.map((c) => c.courseName),
        date: list.map((c) => c.issuedOn),
      }
      // Update only fills in what the file has: a blank cell never wipes a saved value.
      const onConflict =
        parsed.data.existing === 'update'
          ? `DO UPDATE SET
               holder_name = COALESCE(NULLIF(EXCLUDED.holder_name, ''), certificates.holder_name),
               course_code = COALESCE(NULLIF(EXCLUDED.course_code, ''), certificates.course_code),
               course_name = COALESCE(NULLIF(EXCLUDED.course_name, ''), certificates.course_name),
               issued_on   = COALESCE(EXCLUDED.issued_on, certificates.issued_on),
               updated_at  = now()`
          : 'DO NOTHING'
      const done = await query<{ inserted: boolean }>(
        `INSERT INTO certificates (certificate_id, holder_name, course_code, course_name, issued_on)
         SELECT t.id, t.name, t.code, t.course, NULLIF(t.date, '')::date
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[]) AS t(id, name, code, course, date)
         ON CONFLICT (certificate_id) ${onConflict}
         RETURNING (xmax = 0) AS inserted`,
        [cols.id, cols.name, cols.code, cols.course, cols.date]
      )
      added = done.filter((d) => d.inserted).length
      updated = done.length - added
    }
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

const updateSchema = certificateInput.partial().extend({ certificateId: certificateInput.shape.certificateId.optional() })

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
    if ('courseCode' in body) set('course_code', c.courseCode ?? '')
    if ('courseName' in body) set('course_name', c.courseName ?? '')
    if ('issuedOn' in body) {
      params.push(c.issuedOn ?? '')
      sets.push(`issued_on = NULLIF($${params.length}, '')::date`)
    }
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
    const r = /^[0-9a-f-]{36}$/i.test(id) ? await queryOne(`DELETE FROM certificates WHERE id = $1 RETURNING id`, [id]) : null
    if (!r) {
      res.status(404).json({ error: { message: 'Certificate not found', code: 'NOT_FOUND' } })
      return
    }
    res.json({ data: { deleted: true } })
  })
)
