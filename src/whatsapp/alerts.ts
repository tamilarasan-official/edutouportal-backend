import { config } from '../config.js'
import { queueAlertEmail } from '../notify/outbox.js'
import { whatsappBackEmail, whatsappDownEmail } from '../notify/templates.js'
import { queueStats, whatsappSettings } from './queue.js'

/**
 * Emails the team (WhatsApp settings → alertEmails) when WhatsApp stops
 * working, and once more when it is back.
 *
 * Only after WhatsApp was working (or a saved session should be): first-time
 * setup, an expired QR code and "Reset & scan again" never alert.
 *
 *   logged out / stopped          -> alert right away
 *   still reconnecting after 5 min -> alert (short blips and redeploys don't)
 *   connected again after an alert -> "back" email
 *
 * At most one "down" email per 30 minutes.
 */

export type AlertState = 'off' | 'standby' | 'disconnected' | 'connecting' | 'qr' | 'connected' | 'logged_out'

export const DOWN_AFTER_MS = 5 * 60_000
export const MIN_GAP_MS = 30 * 60_000

export interface AlertDeps {
  send: (kind: 'down' | 'back', info: { reason: string; number: string | null }) => Promise<void>
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (t: unknown) => void
}

/** The decision logic, separate from email and timers so it can be tested. */
export function createAlerter(deps: AlertDeps) {
  let expected = false
  let alerted = false
  let lastAlertAt = -Infinity
  let timer: unknown = null
  let last = { reason: '', number: null as string | null }

  const stopTimer = () => {
    if (timer) deps.clearTimer(timer)
    timer = null
  }

  const down = () => {
    stopTimer()
    if (alerted || deps.now() - lastAlertAt < MIN_GAP_MS) return
    alerted = true
    lastAlertAt = deps.now()
    deps.send('down', last).catch((err) => console.error('[whatsapp] could not send the disconnect alert', err))
  }

  return {
    /** A saved session exists (it should connect), or the admin unlinked on purpose. */
    expect(v: boolean) {
      expected = v
      if (!v) {
        stopTimer()
        alerted = false
      }
    },
    onState(state: AlertState, info: { lastError: string | null; me: string | null }) {
      if (info.me) last.number = info.me
      if (state === 'connected') {
        stopTimer()
        expected = true
        if (alerted) {
          alerted = false
          deps.send('back', last).catch((err) => console.error('[whatsapp] could not send the reconnected email', err))
        }
        return
      }
      if (!expected) return
      if (info.lastError) last = { ...last, reason: info.lastError }
      if (state === 'logged_out' || state === 'disconnected') {
        if (!last.reason) last.reason = state === 'logged_out' ? 'WhatsApp logged this device out.' : 'The connection stopped.'
        down()
      } else if ((state === 'connecting' || state === 'qr') && !timer && !alerted) {
        if (!last.reason) last.reason = 'Could not reconnect for 5 minutes.'
        timer = deps.setTimer(() => {
          timer = null
          last = { ...last, reason: `Still reconnecting after 5 minutes. ${last.reason}`.trim() }
          down()
        }, DOWN_AFTER_MS)
      }
    },
  }
}

const istNow = () =>
  new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' IST'

async function sendEmail(kind: 'down' | 'back', info: { reason: string; number: string | null }): Promise<void> {
  const s = await whatsappSettings()
  if (s.alertEmails.length === 0) return
  const waiting = (await queueStats().catch(() => null))?.pending ?? 0
  const adminUrl = `${config.ADMIN_URL.replace(/\/+$/, '')}/whatsapp`
  const at = istNow()
  const mail = kind === 'down' ? whatsappDownEmail({ reason: info.reason, number: info.number, at, waiting, adminUrl }) : whatsappBackEmail({ number: info.number, at, waiting, adminUrl })
  await queueAlertEmail(s.alertEmails, mail)
  console.log(`[whatsapp] ${kind === 'down' ? 'disconnect alert' : 'reconnected email'} queued to ${s.alertEmails.length} address(es)`)
}

export const alerter = createAlerter({
  send: sendEmail,
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms).unref(),
  clearTimer: (t) => clearTimeout(t as NodeJS.Timeout),
})
