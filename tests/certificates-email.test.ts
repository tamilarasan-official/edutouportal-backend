import { after, afterEach, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { PDFDocument } from 'pdf-lib'
import type { Transporter } from 'nodemailer'
import { createUser, startTestServer, stopTestServer, truncateAll } from './helpers.js'
import { setStorageDriver, type StorageDriver } from '../src/storage/index.js'
import { setMailTransport } from '../src/notify/mailer.js'
import { processOutbox } from '../src/notify/outbox.js'
import { query } from '../src/db/pool.js'

function memoryStore(): StorageDriver {
  const files = new Map<string, { body: Buffer; contentType: string }>()
  const k = (b: string, key: string) => `${b}/${key}`
  return {
    name: 'memory',
    async put(b, key, body, contentType) {
      files.set(k(b, key), { body: Buffer.from(body), contentType })
    },
    async get(b, key) {
      const f = files.get(k(b, key))
      return f ? { stream: Readable.from(f.body), size: f.body.length, contentType: f.contentType } : null
    },
    async head(b, key) {
      const f = files.get(k(b, key))
      return f ? { size: f.body.length, contentType: f.contentType } : null
    },
    async delete(b, key) {
      files.delete(k(b, key))
    },
    async list() {
      return [...files.keys()]
    },
  }
}

let sent: { to: string; subject: string; html?: string }[] = []
const fakeTransport = {
  async sendMail(m: { to: string; subject: string; html?: string }) {
    sent.push(m)
    return { messageId: 't' }
  },
} as unknown as Transporter

async function templatePdf(): Promise<Blob> {
  const doc = await PDFDocument.create()
  doc.addPage([842, 595])
  return new Blob([await doc.save()], { type: 'application/pdf' })
}

let base: string
before(async () => {
  base = await startTestServer()
})
after(async () => {
  setStorageDriver(undefined)
  setMailTransport(null)
  await stopTestServer()
})
beforeEach(async () => {
  await truncateAll()
  setStorageDriver(memoryStore())
  setMailTransport(fakeTransport)
  sent = []
})
afterEach(() => {
  setStorageDriver(undefined)
})

describe('bulk generation with email', () => {
  it('publishes and emails each participant a link that opens only their certificate', async () => {
    const admin = await createUser(base, 'admin')
    const up = await admin.client.upload('/api/cms/admin/certificate-templates', await templatePdf(), 'template.pdf', { name: 'Workshop' })
    const r = await admin.client.request('POST', '/api/cms/admin/certificates/bulk-generate', {
      templateId: up.body.data.id,
      courseName: 'First Principles Workshop',
      courseCode: 'FPW01',
      certificateId: 'EDUFPW',
      issuedOn: '2026-12-10',
      programDate: '2026-12-08',
      sendEmail: true,
      participants: [
        { name: 'Asha Rao', email: 'asha@example.com' },
        { name: 'Priya S', email: 'priya@example.com' },
        { name: 'No Mail' },
      ],
    })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.data.generated, 3)
    assert.equal(r.body.data.emailed, 2)
    assert.equal(r.body.data.noEmail, 1)

    await processOutbox()
    assert.deepEqual(sent.map((m) => m.to).sort(), ['asha@example.com', 'priya@example.com'])

    const rows = await query<{ holder_name: string; published: boolean; download_token: string; email_status: string }>(
      `SELECT holder_name, published, download_token, email_status FROM certificates ORDER BY holder_name`,
    )
    const asha = rows.find((x) => x.holder_name === 'Asha Rao')!
    const priya = rows.find((x) => x.holder_name === 'Priya S')!
    const none = rows.find((x) => x.holder_name === 'No Mail')!
    // Emailed certificates are live; the one without an email stays unpublished.
    assert.equal(asha.published, true)
    assert.equal(priya.published, true)
    assert.equal(none.published, false)
    assert.equal(asha.email_status, 'sent')
    // Each participant has their own token, and the emailed link carries it.
    assert.notEqual(asha.download_token, priya.download_token)
    assert.ok(sent.find((m) => m.to === 'asha@example.com')!.html!.includes(encodeURIComponent(asha.download_token)))
    const a = await fetch(`${base}/api/cms/certificates/download/${asha.download_token}`)
    assert.equal(a.status, 200)
    assert.equal(a.headers.get('content-type'), 'application/pdf')
    // The unpublished one's link does not open.
    assert.equal((await fetch(`${base}/api/cms/certificates/download/${none.download_token}`)).status, 404)
  })

  it('does not email anyone unless asked', async () => {
    const admin = await createUser(base, 'admin')
    const up = await admin.client.upload('/api/cms/admin/certificate-templates', await templatePdf(), 'template.pdf', { name: 'Workshop' })
    const r = await admin.client.request('POST', '/api/cms/admin/certificates/bulk-generate', {
      templateId: up.body.data.id,
      courseName: 'Course',
      certificateId: 'BASEX',
      issuedOn: '2026-12-10',
      programDate: '2026-12-08',
      participants: [{ name: 'Asha Rao', email: 'asha@example.com' }],
    })
    assert.equal(r.body.data.emailed, 0)
    await processOutbox()
    assert.equal(sent.length, 0)
  })
})
