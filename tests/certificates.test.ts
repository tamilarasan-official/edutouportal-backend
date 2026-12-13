import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createUser, startTestServer, stopTestServer, truncateAll } from './helpers.js'
import { normaliseId, parseDate } from '../src/certificates/routes.js'

/** Certificate IDs uploaded in admin, checked on edutou.in/verify-certificate. */

let base: string
before(async () => {
  base = await startTestServer()
})
after(stopTestServer)
beforeEach(truncateAll)

const verify = async (id: string) => {
  const r = await fetch(`${base}/api/cms/certificates/${encodeURIComponent(id)}`)
  return { status: r.status, body: (await r.json()) as { data: Record<string, unknown> } }
}

describe('helpers', () => {
  it('normalises IDs and reads Indian date formats', () => {
    assert.equal(normaliseId(' edufsf 0101252 '), 'EDUFSF0101252')
    assert.equal(parseDate('2025-03-12'), '2025-03-12')
    assert.equal(parseDate('12/03/2025'), '2025-03-12')
    assert.equal(parseDate('12-03-25'), '2025-03-12')
    assert.equal(parseDate('12 Mar 2025'), '2025-03-12')
    assert.equal(parseDate('March 12, 2025'), '2025-03-12')
    assert.equal(parseDate(''), '')
    assert.equal(parseDate('31/02/2025'), null)
    assert.equal(parseDate('soon'), null)
  })
})

describe('certificates', () => {
  it('verifies an uploaded ID, in any case and with spaces, and shows only what is on the certificate', async () => {
    const admin = await createUser(base, 'admin')
    const up = await admin.client.request('POST', '/api/cms/admin/certificates/import', {
      rows: [
        { certificateId: 'EDUFSF0101252', name: 'Priya S', courseCode: 'fsf0101', courseName: 'Full Stack Foundations', issuedOn: '12/03/2025' },
        { certificateId: 'EDUFSF0101253' },
      ],
    })
    assert.equal(up.status, 200, JSON.stringify(up.body))
    assert.deepEqual([up.body.data.added, up.body.data.errorCount], [2, 0])

    const ok = await verify('edufsf 0101252')
    assert.equal(ok.status, 200)
    assert.deepEqual(ok.body.data, {
      found: true,
      certificateId: 'EDUFSF0101252',
      status: 'valid',
      name: 'Priya S',
      courseCode: 'FSF0101',
      courseName: 'Full Stack Foundations',
      issuedOn: '2025-03-12',
    })
    assert.equal((await verify('EDUFSF0101253')).body.data.found, true)
    assert.deepEqual((await verify('EDUFSF9999999')).body.data, { found: false, certificateId: 'EDUFSF9999999' })
    assert.equal((await verify('<script>')).body.data.found, false)

    const list = (await admin.client.get('/api/cms/admin/certificates?q=priya')).body
    assert.equal(list.total, 1)
    assert.equal(list.data[0].verifyCount, 1)
    assert.equal(list.stats.checks, 2)
  })

  it('skips IDs already there unless asked to update, never blanking saved values, and reports bad rows', async () => {
    const admin = await createUser(base, 'admin')
    await admin.client.request('POST', '/api/cms/admin/certificates', { certificateId: 'EDU1', name: 'Arun', courseCode: 'FSF0101' })
    const dup = await admin.client.request('POST', '/api/cms/admin/certificates', { certificateId: 'edu1' })
    assert.equal(dup.status, 409)

    const skip = await admin.client.request('POST', '/api/cms/admin/certificates/import', {
      rows: [
        { certificateId: 'EDU1', name: 'Changed' },
        { certificateId: 'EDU2', name: 'Divya' },
        { certificateId: 'edu2', name: 'Other', courseCode: 'DSA0201' },
        { certificateId: 'x' },
        { certificateId: 'EDU3', issuedOn: 'someday' },
      ],
    })
    assert.deepEqual(
      [skip.body.data.added, skip.body.data.updated, skip.body.data.alreadyThere, skip.body.data.repeatedInFile, skip.body.data.errorCount],
      [1, 0, 1, 1, 2]
    )
    assert.equal((await verify('EDU1')).body.data.name, 'Arun')
    const two = (await verify('EDU2')).body.data
    assert.deepEqual([two.name, two.courseCode], ['Divya', 'DSA0201'])

    const upd = await admin.client.request('POST', '/api/cms/admin/certificates/import', {
      existing: 'update',
      rows: [{ certificateId: 'EDU1', name: 'Arun Kumar', courseCode: '' }],
    })
    assert.deepEqual([upd.body.data.added, upd.body.data.updated], [0, 1])
    const v = (await verify('EDU1')).body.data
    assert.deepEqual([v.name, v.courseCode], ['Arun Kumar', 'FSF0101'])
  })

  it('shows a revoked certificate as revoked, and lets admins edit and remove', async () => {
    const admin = await createUser(base, 'admin')
    const c = (await admin.client.request('POST', '/api/cms/admin/certificates', { certificateId: 'EDU9', name: 'Meena' })).body.data
    const rev = await admin.client.request('PUT', `/api/cms/admin/certificates/${c.id}`, { status: 'revoked' })
    assert.equal(rev.status, 200)
    assert.deepEqual([rev.body.data.status, rev.body.data.name], ['revoked', 'Meena'])
    assert.equal((await verify('EDU9')).body.data.status, 'revoked')

    const bad = await admin.client.request('PUT', `/api/cms/admin/certificates/${c.id}`, { issuedOn: '99/99/2025' })
    assert.equal(bad.status, 422)

    assert.equal((await admin.client.request('DELETE', `/api/cms/admin/certificates/${c.id}`)).status, 200)
    assert.equal((await verify('EDU9')).body.data.found, false)
  })

  it('keeps the admin side to admins', async () => {
    const student = await createUser(base, 'student')
    assert.equal((await student.client.get('/api/cms/admin/certificates')).status, 403)
    assert.equal((await student.client.request('POST', '/api/cms/admin/certificates/import', { rows: [{ certificateId: 'EDU1' }] })).status, 403)
    assert.equal((await student.client.get('/api/cms/admin/certificates/id-formats')).status, 403)
    const anon = await fetch(`${base}/api/cms/admin/certificates`)
    assert.equal(anon.status, 401)
  })
})

describe('certificate ID formats and generation', () => {
  it('creates a format, previews and generates sequential IDs with the chosen shape', async () => {
    const admin = await createUser(base, 'admin')
    const made = await admin.client.request('POST', '/api/cms/admin/certificates/id-formats', {
      key: 'free-webinar',
      label: 'Free Webinar',
      prefix: 'edw',
      year: 2026,
      seqPadding: 4,
    })
    assert.equal(made.status, 201, JSON.stringify(made.body))
    assert.equal(made.body.data.prefix, 'EDW')
    assert.equal(made.body.data.nextId, 'EDW-2026-0001')

    // Preview does not consume a number.
    assert.equal((await admin.client.get('/api/cms/admin/certificates/id-formats/free-webinar/preview')).body.data.nextId, 'EDW-2026-0001')

    // Add two with a blank ID -> auto-generated, sequential.
    const a = await admin.client.request('POST', '/api/cms/admin/certificates', { programType: 'free-webinar', name: 'Asha' })
    const b = await admin.client.request('POST', '/api/cms/admin/certificates', { programType: 'free-webinar', name: 'Bala' })
    assert.equal(a.body.data.certificateId, 'EDW-2026-0001')
    assert.equal(b.body.data.certificateId, 'EDW-2026-0002')
    assert.equal(a.body.data.programType, 'free-webinar')
    assert.equal((await verify('EDW-2026-0001')).body.data.name, 'Asha')

    // Editing the format (padding, year, next number) changes future IDs.
    const list = (await admin.client.get('/api/cms/admin/certificates/id-formats')).body.data
    const fmt = list.find((f: { key: string }) => f.key === 'free-webinar')
    await admin.client.request('PUT', `/api/cms/admin/certificates/id-formats/${fmt.id}`, { includeYear: false, seqPadding: 5, nextSeq: 50, separator: '' })
    const c = await admin.client.request('POST', '/api/cms/admin/certificates', { programType: 'free-webinar', name: 'Chitra' })
    assert.equal(c.body.data.certificateId, 'EDW00050')
  })

  it('needs an ID or a known programme type, and separate types keep separate sequences', async () => {
    const admin = await createUser(base, 'admin')
    // No ID and no type -> rejected.
    assert.equal((await admin.client.request('POST', '/api/cms/admin/certificates', { name: 'No ID' })).status, 422)
    // Unknown type -> rejected.
    assert.equal((await admin.client.request('POST', '/api/cms/admin/certificates', { programType: 'nope', name: 'X' })).status, 422)

    await admin.client.request('POST', '/api/cms/admin/certificates/id-formats', { key: 'workshop', label: 'Workshop', prefix: 'EDWK', year: 2026 })
    await admin.client.request('POST', '/api/cms/admin/certificates/id-formats', { key: 'internship', label: 'Internship', prefix: 'EDI', year: 2026 })
    const w = await admin.client.request('POST', '/api/cms/admin/certificates', { programType: 'workshop', name: 'W' })
    const i = await admin.client.request('POST', '/api/cms/admin/certificates', { programType: 'internship', name: 'I' })
    assert.equal(w.body.data.certificateId, 'EDWK-2026-0001')
    assert.equal(i.body.data.certificateId, 'EDI-2026-0001')

    // Duplicate key is rejected.
    assert.equal((await admin.client.request('POST', '/api/cms/admin/certificates/id-formats', { key: 'workshop', label: 'Dup', prefix: 'EDX' })).status, 409)
  })

  it('bulk-imports participants without IDs, generating them for a programme type', async () => {
    const admin = await createUser(base, 'admin')
    await admin.client.request('POST', '/api/cms/admin/certificates/id-formats', { key: 'webinar', label: 'Webinar', prefix: 'EDW', year: 2026 })
    const up = await admin.client.request('POST', '/api/cms/admin/certificates/import', {
      programType: 'webinar',
      rows: [
        { name: 'Asha', email: 'asha@x.dev', courseName: 'First Principles' },
        { name: 'Bala', email: 'bala@x.dev', courseName: 'First Principles' },
      ],
    })
    assert.equal(up.status, 200, JSON.stringify(up.body))
    assert.deepEqual([up.body.data.added, up.body.data.errorCount], [2, 0])
    assert.equal((await verify('EDW-2026-0001')).body.data.name, 'Asha')
    assert.equal((await verify('EDW-2026-0002')).body.data.name, 'Bala')
    // Without IDs and without a type -> each row errors.
    const noType = await admin.client.request('POST', '/api/cms/admin/certificates/import', { rows: [{ name: 'Nobody' }] })
    assert.equal(noType.body.data.errorCount, 1)
  })

  it('writes an audit trail an admin can read', async () => {
    const admin = await createUser(base, 'admin')
    const c = (await admin.client.request('POST', '/api/cms/admin/certificates', { certificateId: 'AUD1', name: 'Mani' })).body.data
    await admin.client.request('PUT', `/api/cms/admin/certificates/${c.id}`, { status: 'revoked' })
    const history = (await admin.client.get(`/api/cms/admin/certificates/${c.id}/history`)).body.data
    assert.deepEqual(
      history.map((h: { action: string }) => h.action),
      ['revoked', 'created']
    )
  })
})
