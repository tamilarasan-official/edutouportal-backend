import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { fillTags } from '../src/certificates/render.js'

const v = {
  name: 'Asha Rao',
  program: 'First Principles Workshop',
  course_code: 'FPW01',
  program_date: '14 December 2026',
  certificate_id: 'EDUFPWOW001',
  issue_date: '17 December 2026',
  description: '',
}

describe('certificate text tags', () => {
  it('fills dates, course and name, case- and space-insensitive', () => {
    assert.equal(
      fillTags('Completed the **{course}** held on {programme_date}, issued { Issue_Date }.', v),
      'Completed the **First Principles Workshop** held on 14 December 2026, issued 17 December 2026.',
    )
    assert.equal(fillTags('{program_date} / {issued_date} / {name}', v), '14 December 2026 / 17 December 2026 / Asha Rao')
  })
  it('leaves unknown or empty tags as typed', () => {
    assert.equal(fillTags('{venue} and {programme_date}', { ...v, program_date: '' }), '{venue} and {programme_date}')
  })
})
