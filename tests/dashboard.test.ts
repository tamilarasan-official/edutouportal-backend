import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Client, createUser, startTestServer, stopTestServer, truncateAll, type TestUser } from './helpers.js'
import { query } from '../src/db/pool.js'
import { istMidnight, windowFor } from '../src/cms/dashboard.js'

/** Admin dashboard: counts by payment state, periods, programme filter, admin only. */

describe('dashboard periods', () => {
  it('starts "today" at midnight IST', () => {
    // 1 Dec 2026, 02:00 IST = 30 Nov 20:30 UTC
    const now = new Date('2026-11-30T20:30:00Z')
    assert.equal(istMidnight(now).toISOString(), '2026-11-30T18:30:00.000Z')
    const w = windowFor('today', now)
    assert.equal(w.prevStart!.toISOString(), '2026-11-29T18:30:00.000Z')
    assert.equal(w.prevEnd!.toISOString(), '2026-11-29T20:30:00.000Z')
    assert.equal(w.bucket, 'hour')
  })

  it('compares rolling windows with the window before', () => {
    const now = new Date('2026-12-01T12:00:00Z')
    const w = windowFor('7d', now)
    assert.equal(w.since!.toISOString(), '2026-11-24T12:00:00.000Z')
    assert.equal(w.prevStart!.toISOString(), '2026-11-17T12:00:00.000Z')
    assert.equal(w.bucket, 'day')
    assert.equal(windowFor('all', now).since, null)
  })
})

let base: string
before(async () => {
  base = await startTestServer()
})
after(stopTestServer)
beforeEach(truncateAll)

/** Current month in IST, YYYY-MM. */
const thisMonth = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 7)

async function seed(): Promise<TestUser> {
  const admin = await createUser(base, 'admin')
  await admin.client.post('/api/cms/admin/categories', { id: 'courses', title: 'Online Programmes', sortOrder: 10 })
  for (const slug of ['paid-workshop', 'free-webinar']) {
    const r = await admin.client.post('/api/cms/admin/programmes', {
      slug,
      status: 'published',
      data: {
        title: slug === 'paid-workshop' ? 'Paid workshop' : 'Free webinar',
        category: 'courses',
        pricing: slug === 'paid-workshop' ? { model: 'paid', amount: 99, currency: 'INR' } : { model: 'free' },
        schedule: { seats: 20, startDate: `${thisMonth()}-${slug === 'paid-workshop' ? '14' : '12'}`, time: '7:00 PM IST' },
        registration: { autoCloseOnSeats: true },
      },
    })
    assert.equal(r.status, 201, JSON.stringify(r.body))
  }
  // [programme, payment_status, order?, created hours ago, updated minutes ago, source, city]
  const rows: [string, string, boolean, number, number, string | null, string][] = [
    ['paid-workshop', 'paid', true, 1, 50, 'instagram', 'chennai'],
    ['paid-workshop', 'paid', true, 30, 1800, 'instagram', 'Chennai '],
    ['paid-workshop', 'pending', true, 0.1, 5, null, 'Madurai'], // in checkout
    ['paid-workshop', 'pending', true, 3, 180, null, 'Madurai'], // abandoned
    ['paid-workshop', 'failed', true, 5, 300, 'google', 'Coimbatore'],
    ['free-webinar', 'not_required', false, 2, 120, null, 'Chennai'],
    ['free-webinar', 'not_required', false, 24 * 20, 24 * 20 * 60, null, 'Salem'], // 20 days ago
  ]
  let n = 0
  for (const [key, pay, order, hoursAgo, updMin, source, city] of rows) {
    n++
    await query(
      `INSERT INTO enrolments (programme_key, programme_title, name, email, whatsapp, profession, city, utm_source,
                               amount, currency, payment_status, razorpay_order_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'Student', $6, $7, $8, $9, $10, $11,
               now() - make_interval(secs => $12::float * 3600), now() - make_interval(mins => $13))`,
      [
        key,
        key === 'paid-workshop' ? 'Paid workshop' : 'Free webinar',
        `Person ${n}`,
        `p${n}@example.com`,
        `+9198765${String(43210 + n)}`,
        city,
        source,
        key === 'paid-workshop' ? 99 : null,
        key === 'paid-workshop' ? 'INR' : null,
        pay,
        order ? `order_${n}` : null,
        hoursAgo,
        updMin,
      ]
    )
  }
  return admin
}

describe('GET /api/cms/admin/dashboard', () => {
  it('counts registrations by payment state for the period', async () => {
    const admin = await seed()
    const r = await admin.client.get('/api/cms/admin/dashboard?range=7d')
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const d = r.body.data
    assert.deepEqual(
      [d.totals.total, d.totals.paid, d.totals.inCheckout, d.totals.unpaid, d.totals.failed, d.totals.free, d.totals.revenue],
      [6, 2, 1, 1, 1, 1, 198]
    )
    // The last 24 hours leave out the 30-hour-old payment.
    assert.deepEqual([d.last24h.total, d.last24h.paid], [5, 1])
    assert.equal(d.series.length >= 7, true)
    assert.equal(d.series.reduce((a: number, b: { total: number }) => a + b.total, 0), 6)
    assert.equal(d.series.reduce((a: number, b: { paid: number }) => a + b.paid, 0), 2)
    assert.deepEqual(d.sources[0], { label: 'Direct', count: 3 })
    assert.deepEqual(d.cities[0], { label: 'Chennai', count: 3 }) // "chennai", "Chennai " and "Chennai" merge
    const paid = d.programmes.find((p: { key: string }) => p.key === 'paid-workshop')
    // Seats held: 2 paid + 1 in checkout (abandoned and failed payments free their seat).
    assert.deepEqual([paid.total, paid.paid, paid.revenue, paid.programme.seats, paid.programme.filled], [5, 2, 198, 20, 3])
    assert.equal(d.hourly.length, 24)
    assert.equal(d.recent.length, 6)
    // Calendar of the current IST month, and programme type/image for the list.
    assert.match(d.calendar.month, /^\d{4}-\d{2}$/)
    assert.equal(Array.isArray(d.calendar.days) && Array.isArray(d.calendar.events), true)
    assert.equal(typeof paid.programme.type, 'string')
  })

  it('marks programme dates on the calendar as free or paid, with their stats', async () => {
    const admin = await seed()
    const cal = (await admin.client.get('/api/cms/admin/dashboard?range=7d')).body.data.calendar
    const byDay = Object.fromEntries(cal.events.map((e: { date: string }) => [e.date.slice(8), e]))
    assert.equal(byDay['14'].kind, 'paid')
    assert.equal(byDay['14'].price.amount, 99)
    assert.equal(byDay['14'].time, '7:00 PM IST')
    assert.deepEqual([byDay['14'].stats.total, byDay['14'].stats.paid, byDay['14'].stats.revenue], [5, 2, 198])
    assert.ok(['Chennai', 'Madurai'].includes(byDay['14'].stats.topCity)) // 2 each ("chennai", "Chennai " merge)
    assert.deepEqual([byDay['14'].seats, byDay['14'].filled, byDay['14'].open], [20, 3, true])
    assert.equal(byDay['12'].kind, 'free')
    assert.equal(byDay['12'].stats.free, 2)
  })

  it('lists online payments only with payment=online, and filters by payment state', async () => {
    const admin = await seed()
    const online = (await admin.client.get('/api/cms/admin/enrolments?payment=online')).body.data
    assert.equal(online.length, 5)
    const paid = (await admin.client.get('/api/cms/admin/enrolments?payment=paid')).body.data
    assert.equal(paid.length, 2)
    const old = (await admin.client.get('/api/cms/admin/dashboard?range=all&month=2020-01')).body.data
    assert.deepEqual([old.calendar.month, old.calendar.days.length, old.calendar.events.length], ['2020-01', 0, 0])
  })

  it('includes older registrations for "all" and filters by programme', async () => {
    const admin = await seed()
    const all = (await admin.client.get('/api/cms/admin/dashboard?range=all')).body.data
    assert.equal(all.totals.total, 7)
    assert.equal(all.previous, null)
    const free = (await admin.client.get('/api/cms/admin/dashboard?range=all&programme=free-webinar')).body.data
    assert.deepEqual([free.totals.total, free.totals.free, free.programmes.length], [2, 2, 1])
    const today = await admin.client.get('/api/cms/admin/dashboard?range=today')
    assert.equal(today.status, 200)
    assert.equal(today.body.data.bucket, 'hour')
  })

  it('is for admins only', async () => {
    await seed()
    assert.equal((await new Client(base).get('/api/cms/admin/dashboard')).status, 401)
    const student = await createUser(base, 'student')
    assert.equal((await student.client.get('/api/cms/admin/dashboard')).status, 403)
  })
})
