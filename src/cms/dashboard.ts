import { Router } from 'express'
import { query, queryOne } from '../db/pool.js'
import { requireRole } from '../middleware/auth.js'
import { filledSeats, PAYMENT_HOLD_MINUTES, registrationState } from './registration.js'
import { programmeDataSchema, type ProgrammeData } from './schema.js'

/**
 * GET /api/cms/admin/dashboard?range=today|24h|7d|30d|90d|all&programme=<slug>&month=YYYY-MM
 *
 * Registration analytics for the admin home page, all from the enrolments
 * table, by registration time (created_at), in IST.
 *
 * Payment states:
 *   paid         payment_status 'paid'
 *   inCheckout   Razorpay order opened in the last 30 minutes, not paid yet
 *   unpaid       pending and not in checkout (abandoned, or pay later)
 *   failed       Razorpay reported a failed payment
 *   refunded     refunded
 *   free         no payment needed
 */
export const dashboardRouter = Router()

export const RANGES = ['today', '24h', '7d', '30d', '90d', 'all'] as const
export type Range = (typeof RANGES)[number]

const HOUR = 3600e3
const DAY = 24 * HOUR
const IST_OFFSET = 5.5 * HOUR

/** Start of the current day in IST. */
export const istMidnight = (now: Date) => new Date(Math.floor((now.getTime() + IST_OFFSET) / DAY) * DAY - IST_OFFSET)

/** The selected window, the equal window before it (for "vs previous"), and the chart bucket. */
export function windowFor(range: Range, now: Date) {
  const t = now.getTime()
  const rolling = { '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY, '90d': 90 * DAY } as const
  if (range === 'today') {
    const since = istMidnight(now)
    // Yesterday, from midnight up to the same time of day.
    return { since, prevStart: new Date(since.getTime() - DAY), prevEnd: new Date(t - DAY), bucket: 'hour' as const }
  }
  if (range === 'all') return { since: null, prevStart: null, prevEnd: null, bucket: 'day' as const }
  const len = rolling[range]
  const since = new Date(t - len)
  return { since, prevStart: new Date(t - 2 * len), prevEnd: since, bucket: range === '24h' ? ('hour' as const) : ('day' as const) }
}

const PAYMENT_CASE = `
  CASE
    WHEN payment_status = 'paid' THEN 'paid'
    WHEN payment_status = 'failed' THEN 'failed'
    WHEN payment_status = 'refunded' THEN 'refunded'
    WHEN payment_status = 'not_required' THEN 'free'
    WHEN razorpay_order_id IS NOT NULL AND updated_at >= now() - make_interval(mins => ${PAYMENT_HOLD_MINUTES}) THEN 'inCheckout'
    ELSE 'unpaid'
  END`

/** $1 = since (or null), $2 = programme slug (or null). */
const FILTER = `($1::timestamptz IS NULL OR created_at >= $1) AND ($2::text IS NULL OR programme_key = $2)`

const PAYMENT_COUNTS = `
  count(*)::int AS total,
  count(*) FILTER (WHERE pay = 'paid')::int AS paid,
  count(*) FILTER (WHERE pay = 'inCheckout')::int AS "inCheckout",
  count(*) FILTER (WHERE pay = 'unpaid')::int AS unpaid,
  count(*) FILTER (WHERE pay = 'failed')::int AS failed,
  count(*) FILTER (WHERE pay = 'refunded')::int AS refunded,
  count(*) FILTER (WHERE pay = 'free')::int AS free,
  COALESCE(sum(amount) FILTER (WHERE pay = 'paid' AND currency = 'INR'), 0)::float AS revenue`

const withPay = (where: string) => `(SELECT *, ${PAYMENT_CASE} AS pay FROM enrolments WHERE ${where}) e`

interface Counts {
  total: number
  paid: number
  inCheckout: number
  unpaid: number
  failed: number
  refunded: number
  free: number
  revenue: number
}

const top = (column: string, limit = 8) => `
  SELECT ${column} AS label, count(*)::int AS count
    FROM enrolments WHERE ${FILTER}
   GROUP BY 1 HAVING ${column} IS NOT NULL ORDER BY 2 DESC, 1 LIMIT ${limit}`

dashboardRouter.get(
  '/admin/dashboard',
  requireRole('admin'),
  async (req, res, next) => {
    try {
      const range: Range = (RANGES as readonly string[]).includes(String(req.query.range)) ? (req.query.range as Range) : '7d'
      const programme = typeof req.query.programme === 'string' && req.query.programme.trim() ? req.query.programme.trim() : null
      const now = new Date()
      const w = windowFor(range, now)
      const p = [w.since, programme]
      // Calendar month (IST), default the current one.
      const nowIst = new Date(now.getTime() + IST_OFFSET)
      const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(req.query.month ?? ''))
        ? String(req.query.month)
        : `${nowIst.getUTCFullYear()}-${String(nowIst.getUTCMonth() + 1).padStart(2, '0')}`

      // Chart: hourly for today/24h, daily otherwise; "all" starts at the first registration
      // and switches to weekly bars past ~4 months so the chart stays readable.
      let bucket: 'hour' | 'day' | 'week' = w.bucket
      let seriesStart = w.since
      if (!seriesStart) {
        const first = await queryOne<{ first: Date | null }>(
          `SELECT min(created_at) AS first FROM enrolments WHERE ($1::text IS NULL OR programme_key = $1)`,
          [programme]
        )
        seriesStart = first?.first ?? istMidnight(now)
        if (now.getTime() - seriesStart.getTime() > 120 * DAY) bucket = 'week'
      }

      const [counts, prev, last24h, today, currencies, statuses, series, byProgramme, sources, mediums, campaigns, cities, professions, hours, emails, whatsapp, recent, programmes, calendarDays] =
        await Promise.all([
          queryOne<Counts>(`SELECT ${PAYMENT_COUNTS} FROM ${withPay(FILTER)}`, p),
          w.prevStart
            ? queryOne<Counts>(
                `SELECT ${PAYMENT_COUNTS} FROM ${withPay(`created_at >= $1 AND created_at < $3 AND ($2::text IS NULL OR programme_key = $2)`)}`,
                [w.prevStart, programme, w.prevEnd]
              )
            : Promise.resolve(null),
          queryOne<Counts>(`SELECT ${PAYMENT_COUNTS} FROM ${withPay(FILTER)}`, [new Date(now.getTime() - DAY), programme]),
          queryOne<Counts>(`SELECT ${PAYMENT_COUNTS} FROM ${withPay(FILTER)}`, [istMidnight(now), programme]),
          query<{ currency: string; paid: number; amount: number }>(
            `SELECT currency, count(*)::int AS paid, COALESCE(sum(amount), 0)::float AS amount
               FROM enrolments WHERE ${FILTER} AND payment_status = 'paid' AND currency IS NOT NULL
              GROUP BY currency ORDER BY 3 DESC`,
            p
          ),
          query<{ status: string; count: number }>(`SELECT status, count(*)::int AS count FROM enrolments WHERE ${FILTER} GROUP BY status`, p),
          query<{ bucket: string; total: number; paid: number; unpaid: number; free: number; revenue: number }>(
            `WITH b AS (
               SELECT generate_series(
                        date_trunc($3, $4::timestamptz AT TIME ZONE 'Asia/Kolkata'),
                        date_trunc($3, now() AT TIME ZONE 'Asia/Kolkata'),
                        ('1 ' || $3)::interval) AS t
             )
             SELECT to_char(b.t, 'YYYY-MM-DD"T"HH24:MI') AS bucket,
                    count(e.id)::int AS total,
                    count(e.id) FILTER (WHERE e.pay = 'paid')::int AS paid,
                    count(e.id) FILTER (WHERE e.pay IN ('inCheckout', 'unpaid', 'failed'))::int AS unpaid,
                    count(e.id) FILTER (WHERE e.pay IN ('free', 'refunded'))::int AS free,
                    COALESCE(sum(e.amount) FILTER (WHERE e.pay = 'paid' AND e.currency = 'INR'), 0)::float AS revenue
               FROM b
               LEFT JOIN ${withPay(FILTER)} ON date_trunc($3, e.created_at AT TIME ZONE 'Asia/Kolkata') = b.t
              GROUP BY b.t ORDER BY b.t`,
            [w.since, programme, bucket, seriesStart]
          ),
          query<Counts & { key: string; title: string }>(
            `SELECT programme_key AS key, (array_agg(programme_title ORDER BY created_at DESC))[1] AS title, ${PAYMENT_COUNTS}
               FROM ${withPay(FILTER)} GROUP BY programme_key ORDER BY total DESC, key`,
            p
          ),
          query<{ label: string; count: number }>(top(`COALESCE(NULLIF(trim(utm_source), ''), 'Direct')`), p),
          query<{ label: string; count: number }>(top(`NULLIF(trim(utm_medium), '')`), p),
          query<{ label: string; count: number }>(top(`NULLIF(trim(utm_campaign), '')`), p),
          query<{ label: string; count: number }>(top(`initcap(NULLIF(trim(city), ''))`), p),
          query<{ label: string; count: number }>(top(`NULLIF(trim(profession), '')`), p),
          query<{ hour: number; count: number }>(
            `SELECT extract(hour FROM created_at AT TIME ZONE 'Asia/Kolkata')::int AS hour, count(*)::int AS count
               FROM enrolments WHERE ${FILTER} GROUP BY 1`,
            p
          ),
          query<{ kind: string; status: string; count: number }>(
            `SELECT o.kind, o.status, count(*)::int AS count
               FROM email_outbox o JOIN enrolments e ON e.id = o.enrolment_id
              WHERE ($1::timestamptz IS NULL OR o.created_at >= $1) AND ($2::text IS NULL OR e.programme_key = $2)
              GROUP BY 1, 2`,
            p
          ),
          query<{ status: string; count: number }>(
            `SELECT o.status, count(*)::int AS count
               FROM whatsapp_outbox o LEFT JOIN enrolments e ON e.id = o.enrolment_id
              WHERE ($1::timestamptz IS NULL OR o.created_at >= $1) AND ($2::text IS NULL OR e.programme_key = $2)
              GROUP BY 1`,
            p
          ),
          query(
            `SELECT id, name, programme_key, programme_title, city, status, amount, currency, created_at, ${PAYMENT_CASE} AS pay
               FROM enrolments WHERE ${FILTER} ORDER BY created_at DESC LIMIT 10`,
            p
          ),
          query<{ id: string; slug: string; status: string; data: unknown }>(
            `SELECT id, slug, status, data FROM cms_programmes ORDER BY sort_order, created_at`
          ),
          // Registrations per IST day of the calendar month.
          query<{ day: number; total: number; paid: number; revenue: number }>(
            `SELECT extract(day FROM created_at AT TIME ZONE 'Asia/Kolkata')::int AS day,
                    count(*)::int AS total,
                    count(*) FILTER (WHERE payment_status = 'paid')::int AS paid,
                    COALESCE(sum(amount) FILTER (WHERE payment_status = 'paid' AND currency = 'INR'), 0)::float AS revenue
               FROM enrolments
              WHERE to_char(created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM') = $1
                AND ($2::text IS NULL OR programme_key = $2)
              GROUP BY 1 ORDER BY 1`,
            [month, programme]
          ),
        ])

      // Seats and open/closed for each programme (live, not limited to the period).
      const parsed = programmes.map((r) => {
        const d = programmeDataSchema.safeParse(r.data)
        return { ...r, data: (d.success ? d.data : r.data) as ProgrammeData }
      })
      const filled = await filledSeats(parsed.map((r) => r.slug))
      const meta = new Map(
        parsed.map((r) => {
          const taken = filled.get(r.slug) ?? 0
          const s = registrationState(r.data, taken, now)
          return [
            r.slug,
            {
              id: r.id,
              status: r.status,
              title: r.data.title,
              type: r.data.type ?? '',
              image: r.data.image?.url ?? '',
              startDate: r.data.schedule.startDate ?? '',
              open: s.open,
              reason: s.reason,
              filled: taken,
              seats: r.data.schedule.seats ?? null,
            },
          ]
        })
      )
      const rows = byProgramme.map((r) => ({ ...r, programme: meta.get(r.key) ?? null }))
      if (!programme) {
        // Published programmes with no registrations in the period still get a row.
        for (const [key, m] of meta) {
          if (m.status === 'published' && !rows.some((r) => r.key === key)) {
            rows.push({ key, title: m.title, total: 0, paid: 0, inCheckout: 0, unpaid: 0, failed: 0, refunded: 0, free: 0, revenue: 0, programme: m })
          }
        }
      }

      // Programmes starting in the calendar month, with all-time stats for the date popup.
      const monthProgrammes = parsed.filter(
        (r) => r.status === 'published' && (r.data.schedule.startDate ?? '').startsWith(month) && (!programme || r.slug === programme)
      )
      const eventStats = new Map(
        (
          await query<{
            key: string; total: number; paid: number; notPaid: number; free: number; revenue: number
            last24h: number; last7d: number; lastAt: Date | null; topSource: string | null; topCity: string | null
          }>(
            `SELECT programme_key AS key,
                    count(*)::int AS total,
                    count(*) FILTER (WHERE payment_status = 'paid')::int AS paid,
                    count(*) FILTER (WHERE payment_status IN ('pending', 'failed'))::int AS "notPaid",
                    count(*) FILTER (WHERE payment_status = 'not_required')::int AS free,
                    COALESCE(sum(amount) FILTER (WHERE payment_status = 'paid' AND currency = 'INR'), 0)::float AS revenue,
                    count(*) FILTER (WHERE created_at >= now() - interval '24 hours')::int AS last24h,
                    count(*) FILTER (WHERE created_at >= now() - interval '7 days')::int AS last7d,
                    max(created_at) AS "lastAt",
                    mode() WITHIN GROUP (ORDER BY COALESCE(NULLIF(trim(utm_source), ''), 'Direct')) AS "topSource",
                    mode() WITHIN GROUP (ORDER BY initcap(trim(city))) AS "topCity"
               FROM enrolments WHERE programme_key = ANY($1) GROUP BY programme_key`,
            [monthProgrammes.map((r) => r.slug)]
          )
        ).map((r) => [r.key, r])
      )
      const events = monthProgrammes.map((r) => {
        const pr = r.data.pricing
        const m = meta.get(r.slug)
        const st = eventStats.get(r.slug)
        return {
          id: r.id,
          date: r.data.schedule.startDate,
          slug: r.slug,
          title: r.data.title,
          type: r.data.type ?? '',
          category: r.data.category,
          hasPage: Boolean(r.data.page?.enabled),
          // Paid = a price is charged; free and hidden-without-price count as free.
          kind: pr.model !== 'free' && (pr.amount ?? 0) > 0 ? ('paid' as const) : ('free' as const),
          price: { amount: pr.amount, currency: pr.currency, compareAt: pr.showCompareAt ? pr.compareAtAmount : null },
          time: r.data.schedule.time ?? '',
          duration: r.data.schedule.duration ?? '',
          mode: r.data.schedule.mode ?? '',
          language: r.data.schedule.language ?? '',
          seats: m?.seats ?? null,
          filled: m?.filled ?? 0,
          open: m?.open ?? true,
          reason: m?.reason ?? null,
          stats: st
            ? { ...st, lastAt: st.lastAt }
            : { total: 0, paid: 0, notPaid: 0, free: 0, revenue: 0, last24h: 0, last7d: 0, lastAt: null, topSource: null, topCity: null },
        }
      })

      const hourly = Array.from({ length: 24 }, (_, h) => hours.find((x) => x.hour === h)?.count ?? 0)
      const email = (kind: string) => {
        const by = (s: string) => emails.filter((x) => x.kind === kind && x.status === s).reduce((a, x) => a + x.count, 0)
        return { sent: by('sent'), pending: by('pending') + by('sending'), failed: by('failed') }
      }
      const wa = (...s: string[]) => whatsapp.filter((x) => s.includes(x.status)).reduce((a, x) => a + x.count, 0)

      res.json({
        data: {
          range,
          programme,
          since: w.since,
          generatedAt: now,
          bucket,
          totals: counts,
          previous: prev,
          last24h,
          today,
          currencies,
          statuses: Object.fromEntries(['new', 'contacted', 'enrolled', 'not_interested'].map((s) => [s, statuses.find((x) => x.status === s)?.count ?? 0])),
          series,
          programmes: rows,
          sources,
          mediums,
          campaigns,
          cities,
          professions,
          hourly,
          delivery: {
            confirmation: email('confirmation'),
            team: email('team'),
            whatsapp: { sent: wa('sent'), pending: wa('pending', 'sending'), failed: wa('failed'), skipped: wa('skipped', 'not_on_whatsapp') },
          },
          recent,
          calendar: {
            month,
            days: calendarDays,
            // Programme start dates in this month (schedule.startDate is YYYY-MM-DD).
            events,
          },
          programmeOptions: parsed.map((r) => ({ slug: r.slug, title: r.data.title, status: r.status })),
        },
      })
    } catch (err) {
      next(err)
    }
  }
)
