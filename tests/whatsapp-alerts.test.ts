import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createUser, startTestServer, stopTestServer, truncateAll } from './helpers.js'
import { query } from '../src/db/pool.js'
import { createAlerter, DOWN_AFTER_MS, MIN_GAP_MS } from '../src/whatsapp/alerts.js'
import { queueAlertEmail } from '../src/notify/outbox.js'
import { whatsappDownEmail } from '../src/notify/templates.js'
import { settingsDefaults } from '../src/cms/schema.js'

/** Emails to the team when WhatsApp disconnects, and when it is back. */

function harness() {
  const sent: { kind: string; reason: string }[] = []
  let now = 0
  let pending: { fn: () => void; at: number } | null = null
  const a = createAlerter({
    send: async (kind, info) => {
      sent.push({ kind, reason: info.reason })
    },
    now: () => now,
    setTimer: (fn, ms) => (pending = { fn, at: now + ms }),
    clearTimer: () => (pending = null),
  })
  const advance = (ms: number) => {
    now += ms
    if (pending && pending.at <= now) {
      const p = pending
      pending = null
      p.fn()
    }
  }
  const s = (state: Parameters<typeof a.onState>[0], lastError: string | null = null) => a.onState(state, { lastError, me: '919999999999' })
  return { a, s, sent, advance }
}

describe('disconnect alerts', () => {
  it('never alerts during first-time setup or an expired QR code', () => {
    const { s, sent } = harness()
    s('disconnected')
    s('connecting')
    s('qr')
    s('disconnected', 'QR code expired. Click Connect to get a new one.')
    assert.deepEqual(sent, [])
  })

  it('alerts right away when a working connection is logged out, then once when back', () => {
    const { s, sent } = harness()
    s('connected')
    s('logged_out', 'Logged out from the phone. Scan the QR code again.')
    s('logged_out', 'Logged out from the phone. Scan the QR code again.') // no repeat
    assert.deepEqual(sent, [{ kind: 'down', reason: 'Logged out from the phone. Scan the QR code again.' }])
    s('connecting')
    s('connected')
    assert.deepEqual(sent.map((x) => x.kind), ['down', 'back'])
  })

  it('ignores short reconnects but alerts after 5 minutes of reconnecting', () => {
    const { s, sent, advance } = harness()
    s('connected')
    s('connecting', 'Connection lost')
    advance(DOWN_AFTER_MS - 1000)
    s('connected') // came back in time
    assert.deepEqual(sent, [])
    s('connecting', 'Connection lost')
    advance(DOWN_AFTER_MS)
    assert.equal(sent.length, 1)
    assert.match(sent[0]!.reason, /Still reconnecting after 5 minutes/)
  })

  it('sends at most one down email per 30 minutes', () => {
    const { s, sent, advance } = harness()
    s('connected')
    s('disconnected', 'Stopped')
    s('connected')
    s('disconnected', 'Stopped again')
    assert.deepEqual(sent.map((x) => x.kind), ['down', 'back'])
    advance(MIN_GAP_MS)
    s('connected')
    s('disconnected', 'Stopped a third time')
    assert.deepEqual(sent.map((x) => x.kind), ['down', 'back', 'down'])
  })

  it('does not alert when the admin unlinks on purpose, but does for a saved session that fails', () => {
    const { a, s, sent } = harness()
    s('connected')
    a.expect(false)
    s('logged_out')
    assert.deepEqual(sent, [])
    // After a restart with a saved session that WhatsApp no longer accepts:
    a.expect(true)
    s('logged_out', 'Session ended. Scan the QR code again.')
    assert.equal(sent.length, 1)
  })
})

let base: string
before(async () => {
  base = await startTestServer()
})
after(stopTestServer)
beforeEach(truncateAll)

describe('alert emails', () => {
  it('goes to the three team addresses by default', () => {
    assert.deepEqual(settingsDefaults.whatsapp.alertEmails, ['bewin@edutou.in', 'sujan@edutou.in', 'whitedevil@edutou.in'])
  })

  it('queues an alert email in the outbox', async () => {
    const mail = whatsappDownEmail({ reason: 'Logged out', number: '919999999999', at: '2 Dec 2026, 10:00 am IST', waiting: 4, adminUrl: 'https://admin.edutou.in/whatsapp' })
    assert.match(mail.subject, /WhatsApp disconnected/)
    assert.match(mail.text, /Messages waiting: 4/)
    await queueAlertEmail(['bewin@edutou.in', 'sujan@edutou.in'], mail)
    const rows = await query<{ kind: string; to_addresses: string[] }>(`SELECT kind, to_addresses FROM email_outbox`)
    assert.deepEqual(rows.map((r) => [r.kind, r.to_addresses]), [['alert', ['bewin@edutou.in', 'sujan@edutou.in']]])
  })

  it('lets the admin change the addresses, and rejects invalid ones', async () => {
    const admin = await createUser(base, 'admin')
    const ok = await admin.client.request('PUT', '/api/cms/admin/settings/whatsapp', { alertEmails: ['Sujan@Edutou.in'] })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.deepEqual((await admin.client.get('/api/cms/admin/settings/whatsapp')).body.data.alertEmails, ['sujan@edutou.in'])
    const bad = await admin.client.request('PUT', '/api/cms/admin/settings/whatsapp', { alertEmails: ['not-an-email'] })
    assert.equal(bad.status, 422)
  })
})
