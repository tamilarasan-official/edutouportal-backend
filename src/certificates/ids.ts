import { z } from 'zod'
import { query, queryOne } from '../db/pool.js'

/**
 * Certificate ID formats and the generator.
 *
 * Each programme type (webinar, workshop, internship, ...) has an admin-editable
 * format and its own running sequence. An ID is built as
 *   prefix [+ separator + year] + separator + zero-padded number
 * e.g. EDW-2026-0001. Prefix, year, separator, padding and the next number are
 * all configurable. The sequence is taken atomically so two generations never
 * collide, and the final ID is still checked for global uniqueness by the
 * caller before it is stored.
 */

export interface FormatRow {
  id: string
  key: string
  label: string
  prefix: string
  include_year: boolean
  year: number
  separator: string
  seq_padding: number
  next_seq: number
  sort_order: number
  created_at: Date
  updated_at: Date
}

export const FORMAT_COLUMNS = `id, key, label, prefix, include_year, year, separator, seq_padding, next_seq, sort_order, created_at, updated_at`

export function buildId(f: Pick<FormatRow, 'prefix' | 'include_year' | 'year' | 'separator' | 'seq_padding'>, seq: number): string {
  const parts = [f.prefix]
  if (f.include_year) parts.push(String(f.year))
  parts.push(String(seq).padStart(f.seq_padding, '0'))
  return parts.join(f.separator)
}

export const toFormat = (r: FormatRow) => ({
  id: r.id,
  key: r.key,
  label: r.label,
  prefix: r.prefix,
  includeYear: r.include_year,
  year: r.year,
  separator: r.separator,
  seqPadding: r.seq_padding,
  nextSeq: r.next_seq,
  sortOrder: r.sort_order,
  /** What the next generated ID will look like. */
  nextId: buildId(r, r.next_seq),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})

export const formatInput = z.object({
  key: z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Key: lowercase letters, numbers and dashes.').max(40)),
  label: z.string().trim().min(1, 'Add a name.').max(60),
  prefix: z
    .string()
    .trim()
    .toUpperCase()
    .pipe(z.string().regex(/^[A-Z0-9]{1,12}$/, 'Prefix: 1 to 12 letters or numbers.')),
  includeYear: z.boolean().default(true),
  year: z.coerce.number().int().min(2000).max(2100).default(new Date().getFullYear()),
  separator: z.enum(['-', '', '/', '_']).default('-'),
  seqPadding: z.coerce.number().int().min(1).max(8).default(4),
  nextSeq: z.coerce.number().int().min(1).default(1),
})

/** Fields an admin may change on an existing format (every field is optional). */
export const formatPatch = formatInput.partial()

/**
 * Atomically take this type's next number and return the formatted ID.
 * Returns null when the type key is unknown.
 */
export async function nextCertificateId(key: string): Promise<string | null> {
  const r = await queryOne<FormatRow & { seq: number }>(
    `UPDATE cert_id_formats SET next_seq = next_seq + 1, updated_at = now()
      WHERE key = $1
      RETURNING ${FORMAT_COLUMNS}, next_seq - 1 AS seq`,
    [key]
  )
  return r ? buildId(r, r.seq) : null
}

/** What the next ID for this type would be, without consuming a number. */
export async function previewCertificateId(key: string): Promise<string | null> {
  const r = await queryOne<FormatRow>(`SELECT ${FORMAT_COLUMNS} FROM cert_id_formats WHERE key = $1`, [key])
  return r ? buildId(r, r.next_seq) : null
}

export async function listFormats() {
  const rows = await query<FormatRow>(`SELECT ${FORMAT_COLUMNS} FROM cert_id_formats ORDER BY sort_order, label`)
  return rows.map(toFormat)
}
