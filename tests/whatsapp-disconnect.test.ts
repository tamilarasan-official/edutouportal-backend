import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { CODES, decideOnClose } from '../src/whatsapp/disconnect.js'

/** What the WhatsApp connection does when it closes, per reason. */

describe('whatsapp disconnect handling', () => {
  it('reconnects at once when WhatsApp asks for a restart (right after linking)', () => {
    const d = decideOnClose(CODES.restartRequired, 1)
    assert.equal(d.action, 'reconnect')
    assert.equal(d.action === 'reconnect' && d.delayMs, 1000)
  })

  it('stops instead of fighting when another session replaces this one', () => {
    const d = decideOnClose(CODES.connectionReplaced, 3)
    assert.equal(d.action, 'stop')
    assert.match(d.action === 'stop' ? d.message : '', /Another session/)
  })

  it('retries 405 (outdated version) a few times, then stops with advice', () => {
    for (const n of [1, 2, 3]) assert.equal(decideOnClose(CODES.connectionFailure, n).action, 'reconnect')
    const d = decideOnClose(CODES.connectionFailure, 4)
    assert.equal(d.action, 'stop')
    assert.match(d.action === 'stop' ? d.message : '', /Reset & scan again/)
  })

  it('stops on 403 so a restricted number is not hammered', () => {
    assert.equal(decideOnClose(CODES.forbidden, 1).action, 'stop')
  })

  it('asks for a new QR scan when the session is gone or invalid', () => {
    for (const code of [CODES.loggedOut, CODES.badSession, CODES.multideviceMismatch]) {
      assert.equal(decideOnClose(code, 1).action, 'rescan', `code ${code}`)
    }
  })

  it('retries network problems with backoff capped at a minute', () => {
    const delays = [1, 2, 3, 4, 5, 6, 10].map((n) => {
      const d = decideOnClose(CODES.connectionLost, n)
      assert.equal(d.action, 'reconnect')
      return d.action === 'reconnect' ? d.delayMs : 0
    })
    assert.deepEqual(delays, [5000, 10000, 20000, 40000, 60000, 60000, 60000])
    assert.equal(decideOnClose(undefined, 1).action, 'reconnect')
    assert.equal(decideOnClose(CODES.unavailableService, 2).action, 'reconnect')
  })
})
