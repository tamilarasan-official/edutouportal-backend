import { after, afterEach, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { PDFDocument } from 'pdf-lib'
import type { Transporter } from 'nodemailer'
import { createUser, startTestServer, stopTestServer, truncateAll, type TestUser } from './helpers.js'
import { setStorageDriver, type StorageDriver } from '../src/storage/index.js'
import { setMailTransport } from '../src/notify/mailer.js'
import { processOutbox } from '../src/notify/outbox.js'
import { queryOne } from '../src/db/pool.js'

/** Certificate generation, distribution and the public magic link. */

// In-memory storage so nothing hits S3 or disk.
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

let sent: { to: string; subject: string; attachments?: { filename: string }[] }[] = []
const fakeTransport = {
  async sendMail(m: { to: string; subject: string; attachments?: { filename: string }[] }) {
    sent.push(m)
    return { messageId: 't' }
  },
} as unknown as Transporter

async function templatePdf(): Promise<Blob> {
  const doc = await PDFDocument.create()
  doc.addPage([842, 595])
  const bytes = await doc.save()
  return new Blob([bytes], { type: 'application/pdf' })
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
  sent = []
  setStorageDriver(memoryStore())
  setMailTransport(fakeTransport)
})
afterEach(() => {
  setStorageDriver(undefined)
  setMailTransport(null)
})

async function addCert(admin: TestUser, over: Record<string, unknown> = {}) {
  const r = await admin.client.request('POST', '/api/cms/admin/certificates', {
    certificateId: 'EDU-GEN-1',
    name: 'Asha Rao',
    email: 'asha@example.com',
    courseName: 'First Principles Workshop',
    issuedOn: '2026-12-10',
    ...over,
  })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  return r.body.data
}

describe('certificate generation', () => {
  it('uploads a template, generates a PDF and serves it to admins', async () => {
    const admin = await createUser(base, 'admin')
    const cert = await addCert(admin)

    const up = await admin.client.upload('/api/cms/admin/certificate-templates', await templatePdf(), 'template.pdf', { name: 'Workshop', programType: 'webinar' })
    assert.equal(up.status, 201, JSON.stringify(up.body))
    const template = up.body.data
    assert.equal(template.fileType, 'pdf')
    assert.ok(template.width > 0 && template.height > 0)

    await admin.client.request('PUT', `/api/cms/admin/certificate-templates/${template.id}`, {
      placeholders: [{ field: 'name', xPct: 0.5, yPct: 0.4, sizePct: 0.06, align: 'center', color: '#111111', bold: true }],
    })

    const gen = await admin.client.request('POST', `/api/cms/admin/certificates/${cert.id}/generate`, { templateId: template.id })
    assert.equal(gen.status, 200, JSON.stringify(gen.body))
    assert.equal(gen.body.data.hasPdf, true)

    // Admin can download the generated PDF.
    const pdf = await fetch(`${base}/api/cms/admin/certificates/${cert.id}/pdf`, { headers: { cookie: admin.client.cookieHeader() } })
    assert.equal(pdf.status, 200)
    assert.equal(pdf.headers.get('content-type'), 'application/pdf')
    const bytes = Buffer.from(await pdf.arrayBuffer())
    assert.equal(bytes.subarray(0, 5).toString('latin1'), '%PDF-')
  })

  it('serves a published certificate on its magic link, stamps revoked, and 404s before publishing', async () => {
    const admin = await createUser(base, 'admin')
    const cert = await addCert(admin)
    await admin.client.request('POST', `/api/cms/admin/certificates/${cert.id}/generate`, {})
    const token = (await queryOne<{ download_token: string }>(`SELECT download_token FROM certificates WHERE id = $1`, [cert.id]))!.download_token
    assert.ok(token && token.length > 10)

    // Not published yet -> 404.
    assert.equal((await fetch(`${base}/api/cms/certificates/download/${token}`)).status, 404)

    // Published -> the PDF streams to anyone with the link.
    await admin.client.request('PUT', `/api/cms/admin/certificates/${cert.id}`, { published: true })
    const ok = await fetch(`${base}/api/cms/certificates/download/${token}`)
    assert.equal(ok.status, 200)
    assert.equal(ok.headers.get('content-type'), 'application/pdf')
    assert.equal(Buffer.from(await ok.arrayBuffer()).subarray(0, 5).toString('latin1'), '%PDF-')

    // Revoked still serves (stamped), and an unknown token is 404.
    await admin.client.request('PUT', `/api/cms/admin/certificates/${cert.id}`, { status: 'revoked' })
    assert.equal((await fetch(`${base}/api/cms/certificates/download/${token}`)).status, 200)
    assert.equal((await fetch(`${base}/api/cms/certificates/download/not-a-real-token-xyz`)).status, 404)
  })

  it('emails each participant their certificate, with the PDF attached when asked', async () => {
    const admin = await createUser(base, 'admin')
    const cert = await addCert(admin)
    // Cannot email before generating.
    assert.equal((await admin.client.request('POST', `/api/cms/admin/certificates/${cert.id}/email`, { attach: true })).status, 422)

    await admin.client.request('POST', `/api/cms/admin/certificates/${cert.id}/generate`, {})
    await admin.client.request('PUT', `/api/cms/admin/certificates/${cert.id}`, { published: true })
    const em = await admin.client.request('POST', `/api/cms/admin/certificates/${cert.id}/email`, { attach: true })
    assert.equal(em.status, 200)
    await processOutbox()
    assert.equal(sent.length, 1)
    assert.deepEqual(sent[0]!.attachments?.map((a) => a.filename), ['EDU-GEN-1.pdf'])
    assert.match(sent[0]!.subject, /First Principles Workshop/)
  })

  it('breaks down counts per course for insights', async () => {
    const admin = await createUser(base, 'admin')
    const mk = (id: string, course: string) => admin.client.request('POST', '/api/cms/admin/certificates', { certificateId: id, name: id, courseName: course })
    const a1 = (await mk('EDU-A1', 'Workshop A')).body.data
    await mk('EDU-A2', 'Workshop A')
    await mk('EDU-B1', 'Workshop B')
    // Generate + publish A1, revoke A2, check A1 twice on the public verify route.
    await admin.client.request('POST', `/api/cms/admin/certificates/${a1.id}/generate`, {})
    await admin.client.request('PUT', `/api/cms/admin/certificates/${a1.id}`, { published: true })
    const a2 = (await admin.client.get('/api/cms/admin/certificates?q=EDU-A2')).body.data[0]
    await admin.client.request('PUT', `/api/cms/admin/certificates/${a2.id}`, { status: 'revoked' })
    await fetch(`${base}/api/cms/certificates/EDU-A1`)
    await fetch(`${base}/api/cms/certificates/EDU-A1`)

    const insights = (await admin.client.get('/api/cms/admin/certificates/insights')).body.data as Array<Record<string, number | string>>
    const A = insights.find((r) => r.course === 'Workshop A')!
    const B = insights.find((r) => r.course === 'Workshop B')!
    assert.deepEqual([A.total, A.generated, A.published, A.revoked, A.valid, A.verifications, A.checked], [2, 1, 1, 1, 1, 2, 1])
    assert.equal(B.total, 1)
  })

  it('bulk-zips generated certificates and keeps it all admin-only', async () => {
    const admin = await createUser(base, 'admin')
    const cert = await addCert(admin)
    await admin.client.request('POST', `/api/cms/admin/certificates/${cert.id}/generate`, {})
    const zip = await fetch(`${base}/api/cms/admin/certificates/download-zip`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: admin.client.cookieHeader() },
      body: JSON.stringify({ ids: [cert.id] }),
    })
    assert.equal(zip.status, 200)
    assert.equal(zip.headers.get('content-type'), 'application/zip')

    const student = await createUser(base, 'student')
    assert.equal((await student.client.get('/api/cms/admin/certificate-templates')).status, 403)
    assert.equal((await student.client.request('POST', `/api/cms/admin/certificates/${cert.id}/generate`, {})).status, 403)

    const dash = (await admin.client.get('/api/cms/admin/certificates/dashboard')).body.data
    assert.equal(dash.generated, 1)
    assert.equal(dash.templates, 0)
  })
})

describe('preview and bulk generation', () => {
  it('previews a certificate and a template without saving anything', async () => {
    const admin = await createUser(base, 'admin')
    const cert = await addCert(admin)

    // On-the-fly certificate preview (blank template). Returns a PDF, saves nothing.
    const prev = await fetch(`${base}/api/cms/admin/certificates/${cert.id}/preview`, { headers: { cookie: admin.client.cookieHeader() } })
    assert.equal(prev.status, 200)
    assert.equal(prev.headers.get('content-type'), 'application/pdf')
    assert.equal(Buffer.from(await prev.arrayBuffer()).subarray(0, 5).toString('latin1'), '%PDF-')
    assert.equal((await admin.client.get('/api/cms/admin/certificates')).body.data[0].hasPdf, false)

    // Template preview with sample data + the placements being edited (incl. course_code, no shrink).
    const up = await admin.client.upload('/api/cms/admin/certificate-templates', await templatePdf(), 't.pdf', { name: 'T' })
    const tpl = up.body.data
    const tprev = await fetch(`${base}/api/cms/admin/certificate-templates/${tpl.id}/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: admin.client.cookieHeader() },
      body: JSON.stringify({ placeholders: [{ field: 'course_code', xPct: 0.5, yPct: 0.5, sizePct: 0.05, align: 'center', color: '#111111', bold: false, fit: false }] }),
    })
    assert.equal(tprev.status, 200)
    assert.equal(tprev.headers.get('content-type'), 'application/pdf')
  })

  it('generates all certificates matching a filter, missing-only by default', async () => {
    const admin = await createUser(base, 'admin')
    const mk = (id: string, course: string, code: string) => admin.client.request('POST', '/api/cms/admin/certificates', { certificateId: id, name: id, courseName: course, courseCode: code })
    await mk('G-1', 'Course X', 'CX1')
    await mk('G-2', 'Course X', 'CX1')
    await mk('H-1', 'Course Y', 'CY1')

    const r = await admin.client.request('POST', '/api/cms/admin/certificates/generate-matching', { course: 'CX1' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual([r.body.data.matched, r.body.data.generated], [2, 2])
    assert.equal((await admin.client.get('/api/cms/admin/certificates?q=H-1')).body.data[0].hasPdf, false)

    // Default only does the ones without a PDF -> 0 now.
    assert.equal((await admin.client.request('POST', '/api/cms/admin/certificates/generate-matching', { course: 'CX1' })).body.data.generated, 0)
    // regenerate redoes them.
    assert.equal((await admin.client.request('POST', '/api/cms/admin/certificates/generate-matching', { course: 'CX1', regenerate: true })).body.data.generated, 2)
  })
})
