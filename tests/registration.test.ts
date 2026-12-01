import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Client, createUser, startTestServer, stopTestServer, truncateAll, type TestUser } from './helpers.js'
import { query } from '../src/db/pool.js'
import { programmeDataSchema } from '../src/cms/schema.js'
import { DEFAULT_CLOSED_MESSAGE, registrationState } from '../src/cms/registration.js'

/**
 * Registrations: manual close, auto-close when seats are full, auto-close at a
 * date, and "Only X seats left" only when auto-close by seats is on.
 */

const data = (registration: Record<string, unknown> = {}, seats: number | null = null) =>
  programmeDataSchema.parse({
    title: 'Test webinar',
    category: 'courses',
    type: 'Webinar',
    pricing: { model: 'free' },
    schedule: { seats },
    registration,
  })

describe('registration rules', () => {
  it('is open by default, with no seat count shown', () => {
    const s = registrationState(data({}, 100), 99)
    assert.equal(s.open, true)
    assert.equal(s.seatsLeft, null)
    assert.equal(s.message, DEFAULT_CLOSED_MESSAGE)
  })

  it('closes by hand, with a custom message', () => {
    const s = registrationState(data({ closed: true, closedMessage: 'Next batch in January.' }), 0)
    assert.deepEqual([s.open, s.reason, s.message], [false, 'manual', 'Next batch in January.'])
  })

  it('auto-closes when seats are full, and shows seats left only then', () => {
    const d = data({ autoCloseOnSeats: true }, 10)
    assert.deepEqual([registrationState(d, 7).open, registrationState(d, 7).seatsLeft], [true, 3])
    assert.deepEqual([registrationState(d, 10).open, registrationState(d, 10).reason], [false, 'seats'])
    // Without a seat number, auto-close by seats does nothing.
    assert.equal(registrationState(data({ autoCloseOnSeats: true }, null), 500).open, true)
  })

  it('auto-closes at the closing time', () => {
    const d = data({ autoCloseAtEnabled: true, closeAt: '2026-12-12T18:00:00+05:30' })
    assert.equal(registrationState(d, 0, new Date('2026-12-12T12:29:59Z')).open, true)
    const after = registrationState(d, 0, new Date('2026-12-12T12:30:00Z'))
    assert.deepEqual([after.open, after.reason], [false, 'date'])
    // A date set but the switch off: ignored.
    assert.equal(registrationState(data({ closeAt: '2020-01-01T00:00:00Z' }), 0).open, true)
  })

  it('requires a closing time when auto-close by date is on', () => {
    const r = programmeDataSchema.safeParse({ title: 'Test webinar', category: 'c', registration: { autoCloseAtEnabled: true } })
    assert.equal(r.success, false)
  })
})

let base: string
before(async () => {
  base = await startTestServer()
})
after(stopTestServer)
beforeEach(truncateAll)

const signup = (n: number) => ({
  name: `Person ${n}`,
  email: `p${n}@example.com`,
  phone: `98765${String(43210 + n).padStart(5, '0')}`,
  profession: 'Student',
  city: 'Chennai',
})

async function setup(registration: Record<string, unknown> = {}, seats: number | null = null, extra: Record<string, unknown> = {}) {
  const admin: TestUser = await createUser(base, 'admin')
  await admin.client.post('/api/cms/admin/categories', { id: 'courses', title: 'Online Programmes', sortOrder: 10 })
  const res = await admin.client.post('/api/cms/admin/programmes', {
    slug: 'webinar',
    status: 'published',
    data: { title: 'Webinar', category: 'courses', type: 'Webinar', pricing: { model: 'free' }, schedule: { seats }, registration, ...extra },
  })
  assert.equal(res.status, 201, JSON.stringify(res.body))
  return { admin, id: res.body.data.id as string }
}

const enrol = (n: number) => new Client(base).post('/api/cms/enrol', { ...signup(n), programme: 'webinar' })
const sitePublic = async () => (await new Client(base).get('/api/cms/site')).body.data.programmes[0].registration

describe('registrations through the API', () => {
  it('existing programmes stay open and the site shows no seat count', async () => {
    await setup({}, 50)
    assert.deepEqual(await sitePublic(), { open: true, message: DEFAULT_CLOSED_MESSAGE, seatsLeft: null })
    assert.equal((await enrol(1)).status, 201)
  })

  it('refuses enrolments when closed by hand, and the quick toggle reopens', async () => {
    const { admin, id } = await setup()
    const closed = await admin.client.request('PATCH', `/api/cms/admin/programmes/${id}/registration`, { closed: true })
    assert.equal(closed.status, 200)
    assert.equal(closed.body.data.registration.open, false)
    assert.equal(closed.body.data.data.title, 'Webinar') // nothing else changed

    const refused = await enrol(1)
    assert.equal(refused.status, 409)
    assert.equal(refused.body.error.code, 'REGISTRATION_CLOSED')
    assert.equal((await sitePublic()).open, false)

    await admin.client.request('PATCH', `/api/cms/admin/programmes/${id}/registration`, { closed: false })
    assert.equal((await enrol(1)).status, 201)
  })

  it('closes itself when seats fill, counting down "seats left"', async () => {
    const { admin } = await setup({ autoCloseOnSeats: true }, 2)
    assert.equal((await sitePublic()).seatsLeft, 2)
    assert.equal((await enrol(1)).status, 201)
    assert.equal((await sitePublic()).seatsLeft, 1)
    assert.equal((await enrol(2)).status, 201)
    assert.deepEqual(await sitePublic(), { open: false, message: DEFAULT_CLOSED_MESSAGE, seatsLeft: 0 })
    assert.equal((await enrol(3)).status, 409)

    const list = (await admin.client.get('/api/cms/admin/programmes')).body.data
    assert.deepEqual([list[0].registration.reason, list[0].registration.filled, list[0].registration.seats], ['seats', 2, 2])
  })

  it('gives the last seat to exactly one of several people enrolling at once', async () => {
    await setup({ autoCloseOnSeats: true }, 3)
    const results = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map((n) => enrol(n)))
    assert.equal(results.filter((r) => r.status === 201).length, 3)
    assert.equal(results.filter((r) => r.status === 409).length, 5)
    const [{ count }] = await query<{ count: number }>(`SELECT count(*)::int AS count FROM enrolments WHERE programme_key = 'webinar'`)
    assert.equal(count, 3)
  })

  it('closes at the closing time', async () => {
    await setup({ autoCloseAtEnabled: true, closeAt: new Date(Date.now() - 60_000).toISOString() })
    assert.equal((await sitePublic()).open, false)
    assert.equal((await enrol(1)).status, 409)
  })

  it('releases seats held by abandoned online payments after 30 minutes, never failed ones', async () => {
    await setup({ autoCloseOnSeats: true }, 2)
    const insert = (n: number, status: string, order: string | null, minutesAgo: number) =>
      query(
        `INSERT INTO enrolments (programme_key, programme_title, name, email, whatsapp, profession, city, payment_status, razorpay_order_id, updated_at)
         VALUES ('webinar', 'Webinar', $1, $2, $3, 'Student', 'Chennai', $4, $5, now() - make_interval(mins => $6))`,
        [`P${n}`, `h${n}@x.dev`, `+9190000000${n}`, status, order, minutesAgo]
      )
    await insert(1, 'pending', 'order_old', 45) // abandoned: released
    await insert(2, 'failed', 'order_failed', 1) // failed: not counted
    await insert(3, 'pending', 'order_new', 5) // paying right now: holds a seat
    assert.equal((await sitePublic()).seatsLeft, 1)
  })

  it('validates the settings when saving', async () => {
    const admin: TestUser = await createUser(base, 'admin')
    await admin.client.post('/api/cms/admin/categories', { id: 'courses', title: 'Online Programmes', sortOrder: 10 })
    const res = await admin.client.post('/api/cms/admin/programmes', {
      slug: 'x',
      data: { title: 'X', category: 'courses', registration: { autoCloseAtEnabled: true, closeAt: '' } },
    })
    assert.equal(res.status, 422)
  })
})
