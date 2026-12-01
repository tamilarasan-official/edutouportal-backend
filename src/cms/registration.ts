import type pg from 'pg'
import { query } from '../db/pool.js'
import type { ProgrammeData } from './schema.js'

/**
 * Whether a programme is taking registrations.
 *
 * Closed when any of these is true (whichever comes first):
 *   - the admin closed it by hand (registration.closed)
 *   - auto-close by seats is on and every seat is taken (schedule.seats)
 *   - auto-close by date is on and the closing time has passed
 *
 * The seats-left count is only ever shown when auto-close by seats is on.
 */

export const DEFAULT_CLOSED_MESSAGE = 'Registrations are closed. All slots are full.'

/** An unfinished online payment holds its seat this long, then releases it. */
export const PAYMENT_HOLD_MINUTES = 30

export type ClosedReason = 'manual' | 'seats' | 'date'

export interface RegistrationState {
  open: boolean
  reason: ClosedReason | null
  message: string
  /** Seats taken; null when auto-close by seats is off. */
  filled: number | null
  /** Seats left; null when auto-close by seats is off. */
  seatsLeft: number | null
  seats: number | null
  closeAt: string | null
}

export function registrationState(data: ProgrammeData, filled: number, now: Date = new Date()): RegistrationState {
  const reg = data.registration
  const seats = data.schedule.seats
  const bySeats = reg.autoCloseOnSeats && seats != null && seats > 0
  const closeAt = reg.autoCloseAtEnabled && reg.closeAt ? new Date(reg.closeAt) : null
  const validCloseAt = closeAt && !Number.isNaN(closeAt.getTime()) ? closeAt : null

  let reason: ClosedReason | null = null
  if (reg.closed) reason = 'manual'
  else if (bySeats && filled >= seats) reason = 'seats'
  else if (validCloseAt && now.getTime() >= validCloseAt.getTime()) reason = 'date'

  return {
    open: reason === null,
    reason,
    message: reg.closedMessage || DEFAULT_CLOSED_MESSAGE,
    filled: bySeats ? filled : null,
    seatsLeft: bySeats ? Math.max(0, seats - filled) : null,
    seats: bySeats ? seats : null,
    closeAt: validCloseAt ? validCloseAt.toISOString() : null,
  }
}

/**
 * Seats taken, per programme slug. Counts everyone except unfinished online
 * payments older than the hold window and failed payments.
 */
const FILLED_SQL = `
  SELECT programme_key, count(*)::int AS filled
    FROM enrolments
   WHERE programme_key = ANY($1)
     AND ($2::uuid IS NULL OR id <> $2::uuid)
     AND payment_status <> 'failed'
     AND NOT (payment_status = 'pending' AND razorpay_order_id IS NOT NULL
              AND updated_at < now() - make_interval(mins => ${PAYMENT_HOLD_MINUTES}))
   GROUP BY programme_key`

export async function filledSeats(slugs: string[], db?: pg.PoolClient, excludeId: string | null = null): Promise<Map<string, number>> {
  if (slugs.length === 0) return new Map()
  const rows = db
    ? (await db.query<{ programme_key: string; filled: number }>(FILLED_SQL, [slugs, excludeId])).rows
    : await query<{ programme_key: string; filled: number }>(FILLED_SQL, [slugs, excludeId])
  return new Map(rows.map((r) => [r.programme_key, r.filled]))
}

/** Serialises enrolments for one programme so two people cannot take the last seat. */
export async function lockProgramme(db: pg.PoolClient, slug: string): Promise<void> {
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('enrol:' || $1))`, [slug])
}
