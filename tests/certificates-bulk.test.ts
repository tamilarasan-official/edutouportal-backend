import { after, afterEach, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { PDFDocument } from 'pdf-lib'
import { createUser, startTestServer, stopTestServer, truncateAll } from './helpers.js'
import { setStorageDriver, type StorageDriver } from '../src/storage/index.js'
import { query } from '../src/db/pool.js'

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
  await stopTestServer()
})
beforeEach(async () => {
  await truncateAll()
  setStorageDriver(memoryStore())
})
afterEach(() => {
  setStorageDriver(undefined)
})

describe('bulk certificate generation', () => {
  it('generates one certificate per participant with unique IDs, de-duping names', async () => {
    const admin = await createUser(base, 'admin')
    const up = await admin.client.upload('/api/cms/admin/certificate-templates', await templatePdf(), 'template.pdf', { name: 'Workshop' })
    assert.equal(up.status, 201, JSON.stringify(up.body))
    const templateId = up.body.data.id

    const r = await admin.client.request('POST', '/api/cms/admin/certificates/bulk-generate', {
      templateId,
      courseName: 'Full Stack Foundations',
      certificateId: 'EDUFSF0101',
      issuedOn: '2026-12-10',
      programDate: '2026-12-08',
      participants: [{ name: 'Asha Rao' }, { name: 'Priya S', email: 'priya@example.com' }, { name: 'Aravind Kumar' }, { name: 'asha rao' }],
    })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    // Four rows, but "asha rao" duplicates "Asha Rao" -> 3 generated, 1 skipped.
    assert.equal(r.body.data.generated, 3, JSON.stringify(r.body.data))
    assert.equal(r.body.data.duplicatesSkipped, 1)
    assert.equal(r.body.data.errorCount, 0)

    const rows = await query<{ certificate_id: string; holder_name: string; course_name: string; file_status: string | null; template_id: string | null }>(
      `SELECT certificate_id, holder_name, course_name, file_status, template_id FROM certificates ORDER BY certificate_id`,
    )
    assert.equal(rows.length, 3)
    // Unique, sequence-derived IDs from the base.
    assert.deepEqual(
      rows.map((x) => x.certificate_id),
      ['EDUFSF0101-0001', 'EDUFSF0101-0002', 'EDUFSF0101-0003'],
    )
    // Every record carries the course name, template and a generated PDF.
    for (const x of rows) {
      assert.equal(x.course_name, 'Full Stack Foundations')
      assert.equal(x.template_id, templateId)
      assert.equal(x.file_status, 'generated')
    }
    assert.ok(rows.some((x) => x.holder_name === 'Priya S'))
  })

  it('continues the ID sequence past certificates that already exist', async () => {
    const admin = await createUser(base, 'admin')
    const up = await admin.client.upload('/api/cms/admin/certificate-templates', await templatePdf(), 'template.pdf', { name: 'Workshop' })
    const templateId = up.body.data.id

    const once = {
      templateId,
      courseName: 'Course',
      certificateId: 'BASE1',
      issuedOn: '2026-12-10',
      programDate: '2026-12-08',
      participants: [{ name: 'One' }, { name: 'Two' }],
    }
    assert.equal((await admin.client.request('POST', '/api/cms/admin/certificates/bulk-generate', once)).status, 200)
    const second = await admin.client.request('POST', '/api/cms/admin/certificates/bulk-generate', { ...once, participants: [{ name: 'Three' }] })
    assert.equal(second.status, 200, JSON.stringify(second.body))
    assert.equal(second.body.data.generated, 1)

    const ids = (await query<{ certificate_id: string }>(`SELECT certificate_id FROM certificates ORDER BY certificate_id`)).map((x) => x.certificate_id)
    assert.deepEqual(ids, ['BASE1-0001', 'BASE1-0002', 'BASE1-0003'])
  })

  it('rejects missing required fields', async () => {
    const admin = await createUser(base, 'admin')
    const bad = await admin.client.request('POST', '/api/cms/admin/certificates/bulk-generate', {
      courseName: 'Course',
      certificateId: 'BASE2',
      issuedOn: '',
      programDate: '2026-12-08',
      participants: [{ name: 'One' }],
    })
    assert.equal(bad.status, 422, JSON.stringify(bad.body))

    const noPeople = await admin.client.request('POST', '/api/cms/admin/certificates/bulk-generate', {
      courseName: 'Course',
      certificateId: 'BASE2',
      issuedOn: '2026-12-10',
      programDate: '2026-12-08',
      participants: [],
    })
    assert.equal(noPeople.status, 422, JSON.stringify(noPeople.body))
  })
})
