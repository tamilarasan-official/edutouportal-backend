import makeWASocket, {
  Browsers,
  BufferJSON,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  initAuthCreds,
  proto,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataTypeMap,
  type WASocket,
} from '@whiskeysockets/baileys'
import QRCode from 'qrcode'
import type { PoolClient } from 'pg'
import { pool, query, queryOne } from '../db/pool.js'
import { alerter } from './alerts.js'
import { decideOnClose } from './disconnect.js'
import { startSenderLoop, type WhatsAppTransport } from './sender.js'

/**
 * The owner's WhatsApp number as a linked device (like WhatsApp Web), via
 * Baileys. The session lives in the whatsapp_auth table, so after a redeploy
 * the API reconnects on its own; a QR scan is needed only the first time or
 * after "Unlink".
 */

export type ConnectionState = 'off' | 'standby' | 'disconnected' | 'connecting' | 'qr' | 'connected' | 'logged_out'

const status: {
  state: ConnectionState
  qrDataUrl: string | null
  me: string | null
  lastError: string | null
  since: string
  attempts: number
  nextRetryAt: string | null
} = {
  state: 'off',
  qrDataUrl: null,
  me: null,
  lastError: null,
  since: new Date().toISOString(),
  attempts: 0,
  nextRetryAt: null,
}

let sock: WASocket | null = null
let reconnectTimer: NodeJS.Timeout | null = null
let watchdog: NodeJS.Timeout | null = null
let reconnectAttempts = 0
let qrShown = 0
/** Held for the life of the process by the one instance allowed to run WhatsApp. */
let lockClient: PoolClient | null = null
const LOCK_KEY = 7_340_211 // arbitrary, unique to the WhatsApp sender

export const whatsappStatus = () => ({ ...status })

function setState(state: ConnectionState, extra: Partial<typeof status> = {}) {
  Object.assign(status, { state, since: new Date().toISOString() }, extra)
  // Email the team if WhatsApp stays down (see alerts.ts).
  alerter.onState(state, { lastError: status.lastError, me: status.me })
}

// ---------------------------------------------------------------------------
// Session storage in Postgres (same shape as Baileys' useMultiFileAuthState)
// ---------------------------------------------------------------------------

async function readData<T>(id: string): Promise<T | null> {
  const row = await queryOne<{ value: unknown }>('SELECT value FROM whatsapp_auth WHERE id = $1', [id])
  return row ? (JSON.parse(JSON.stringify(row.value), BufferJSON.reviver) as T) : null
}

async function writeData(id: string, data: unknown): Promise<void> {
  await query(
    `INSERT INTO whatsapp_auth (id, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (id) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [id, JSON.stringify(data, BufferJSON.replacer)]
  )
}

async function removeData(id: string): Promise<void> {
  await query('DELETE FROM whatsapp_auth WHERE id = $1', [id])
}

async function useDbAuthState(): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }> {
  const creds = (await readData<AuthenticationCreds>('creds')) ?? initAuthCreds()
  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data: { [id: string]: SignalDataTypeMap[typeof type] } = {}
          await Promise.all(
            ids.map(async (id) => {
              let value = await readData<unknown>(`${type}-${id}`)
              if (type === 'app-state-sync-key' && value) value = proto.Message.AppStateSyncKeyData.fromObject(value as object)
              if (value) data[id] = value as SignalDataTypeMap[typeof type]
            })
          )
          return data
        },
        set: async (data) => {
          const tasks: Promise<void>[] = []
          for (const category of Object.keys(data) as (keyof SignalDataTypeMap)[]) {
            for (const id of Object.keys(data[category] ?? {})) {
              const value = data[category]?.[id]
              tasks.push(value ? writeData(`${category}-${id}`, value) : removeData(`${category}-${id}`))
            }
          }
          await Promise.all(tasks)
        },
      },
    },
    saveCreds: () => writeData('creds', creds),
  }
}

export async function hasSession(): Promise<boolean> {
  const creds = await readData<AuthenticationCreds>('creds')
  return Boolean(creds?.registered || creds?.me)
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

// Baileys is chatty; keep only warnings and errors.
const logger = {
  level: 'warn',
  child() {
    return logger
  },
  trace() {},
  debug() {},
  info() {},
  warn(obj: unknown, msg?: string) {
    console.warn('[whatsapp]', msg ?? '', typeof obj === 'string' ? obj : '')
  },
  error(obj: unknown, msg?: string) {
    console.error('[whatsapp]', msg ?? '', obj instanceof Error ? obj.message : '')
  },
}

/**
 * The WhatsApp Web version to announce. WhatsApp refuses clients announcing an
 * outdated version (close code 405), so ask web.whatsapp.com for the current
 * one on every connect; fall back to Baileys' published version, then to the
 * version bundled with the library.
 */
async function protocolVersion(): Promise<[number, number, number] | undefined> {
  const within = <T>(p: Promise<T>) =>
    Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), 6000).unref())])
  const web = await within(
    fetchLatestWaWebVersion({ timeout: 5000 })
      .then((v) => (v.isLatest ? (v.version as [number, number, number]) : undefined))
      .catch(() => undefined)
  )
  if (web) {
    console.log(`[whatsapp] using WhatsApp Web version ${web.join('.')}`)
    return web
  }
  const published = await within(
    fetchLatestBaileysVersion({ timeout: 5000 })
      .then((v) => v.version as [number, number, number])
      .catch(() => undefined)
  )
  if (published) console.warn(`[whatsapp] web.whatsapp.com version lookup failed; using ${published.join('.')}`)
  return published
}

function clearTimers() {
  if (reconnectTimer) clearTimeout(reconnectTimer)
  if (watchdog) clearTimeout(watchdog)
  reconnectTimer = null
  watchdog = null
}

function scheduleReconnect(delayMs: number, message: string | null) {
  clearTimers()
  setState('connecting', { lastError: message, attempts: reconnectAttempts, nextRetryAt: new Date(Date.now() + delayMs).toISOString() })
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    connect().catch((err) => setState('disconnected', { lastError: (err as Error).message, nextRetryAt: null }))
  }, delayMs)
  reconnectTimer.unref()
}

/**
 * Open the connection. `force` drops a connection that is stuck connecting
 * (the admin's "Reconnect now").
 */
export async function connect({ force = false } = {}): Promise<void> {
  if (status.state === 'standby') return
  if (!force && sock && (status.state === 'connected' || status.state === 'connecting' || status.state === 'qr')) return
  clearTimers()
  if (sock) {
    const old = sock
    sock = null
    try {
      old.end(undefined)
    } catch {
      // already closed
    }
  }
  setState('connecting', { qrDataUrl: null, lastError: status.lastError, nextRetryAt: null })
  qrShown = 0

  const { state, saveCreds } = await useDbAuthState()
  const version = await protocolVersion()

  const socket = makeWASocket({
    auth: state,
    ...(version ? { version } : {}),
    logger: logger as never,
    browser: Browsers.macOS('Desktop'),
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    connectTimeoutMs: 30_000,
  })
  sock = socket

  // Watchdog: if nothing comes of this attempt in 90 s, close it so the close
  // handler retries, rather than showing "Connecting…" forever.
  watchdog = setTimeout(() => {
    if (sock === socket && status.state === 'connecting') {
      console.warn('[whatsapp] connect attempt timed out; retrying')
      try {
        socket.end(new Error('Connection attempt timed out'))
      } catch {
        // ignore
      }
    }
  }, 90_000)
  watchdog.unref()

  socket.ev.on('creds.update', () => {
    saveCreds().catch((err) => console.error('[whatsapp] could not save session', err))
  })

  socket.ev.on('connection.update', async (u) => {
    if (sock !== socket) return
    if (u.qr) {
      if (watchdog) clearTimeout(watchdog)
      qrShown += 1
      // Stop offering codes after ~3 minutes if nobody scans; the admin can try again.
      if (qrShown > 8) {
        sock = null
        setState('disconnected', { qrDataUrl: null, lastError: 'QR code expired. Click Connect to get a new one.', nextRetryAt: null })
        socket.end(undefined)
        return
      }
      setState('qr', { qrDataUrl: await QRCode.toDataURL(u.qr, { margin: 1, width: 280 }) })
    }
    if (u.connection === 'open') {
      clearTimers()
      reconnectAttempts = 0
      setState('connected', {
        qrDataUrl: null,
        me: socket.user?.id?.split(':')[0]?.split('@')[0] ?? null,
        lastError: null,
        attempts: 0,
        nextRetryAt: null,
      })
      console.log(`[whatsapp] connected as +${status.me}`)
    }
    if (u.connection === 'close') {
      if (watchdog) clearTimeout(watchdog)
      sock = null
      if (status.state === 'disconnected') return // QR expired above
      const err = u.lastDisconnect?.error as { message?: string; output?: { statusCode?: number } } | undefined
      const code = err?.output?.statusCode
      reconnectAttempts += 1
      const decision = decideOnClose(code, reconnectAttempts)
      console.warn(`[whatsapp] connection closed (code ${code ?? 'none'}: ${err?.message ?? 'no detail'}) -> ${decision.action}`)
      if (decision.action === 'reconnect') {
        scheduleReconnect(decision.delayMs, decision.message ?? err?.message ?? null)
      } else if (decision.action === 'rescan') {
        // The saved login is no longer valid; a new QR scan creates a new one.
        await query('DELETE FROM whatsapp_auth').catch(() => {})
        setState('logged_out', { qrDataUrl: null, me: null, lastError: decision.message, nextRetryAt: null })
      } else {
        setState('disconnected', { qrDataUrl: null, lastError: decision.message, nextRetryAt: null })
      }
    }
  })
}

/** Unlink this device from the phone and forget the session. */
export async function logout(): Promise<void> {
  clearTimers()
  const s = sock
  sock = null
  try {
    await s?.logout()
  } catch {
    // Already gone; the session is cleared below either way.
  }
  await query('DELETE FROM whatsapp_auth')
  alerter.expect(false) // unlinked on purpose: no alert
  setState('logged_out', { qrDataUrl: null, me: null, lastError: null })
}

const jid = (e164: string) => `${e164.replace(/\D/g, '')}@s.whatsapp.net`

export const baileysTransport: WhatsAppTransport = {
  isConnected: () => status.state === 'connected' && sock !== null,
  async exists(e164) {
    if (!sock) throw new Error('WhatsApp is not connected')
    const results = (await sock.onWhatsApp(jid(e164))) ?? []
    return Boolean(results[0]?.exists)
  },
  async typing(e164, ms) {
    if (!sock) throw new Error('WhatsApp is not connected')
    await sock.sendPresenceUpdate('composing', jid(e164))
    await new Promise((r) => setTimeout(r, ms))
    await sock.sendPresenceUpdate('paused', jid(e164))
  },
  async send(e164, text) {
    if (!sock) throw new Error('WhatsApp is not connected')
    await sock.sendMessage(jid(e164), { text })
  },
}

/**
 * Only one server instance may hold the WhatsApp login: two would keep
 * replacing each other's connection (for example while a deploy starts the new
 * container before stopping the old one). A Postgres advisory lock, held on a
 * dedicated connection for the life of the process, decides which.
 */
async function acquireLock(): Promise<boolean> {
  if (lockClient) return true
  const client = await pool.connect()
  try {
    const r = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [LOCK_KEY])
    if (r.rows[0]?.locked) {
      lockClient = client
      client.on('error', () => {
        // Connection dropped: the lock is gone with it; try again shortly.
        lockClient = null
      })
      return true
    }
  } catch (err) {
    console.error('[whatsapp] lock check failed', err)
  }
  client.release()
  return false
}

/**
 * Called once at API startup (when WHATSAPP_ENABLED=true). Waits until this
 * instance holds the lock, then reconnects an existing session and starts the
 * sending loop. Without a session it waits for an admin to click Connect.
 */
export async function startWhatsApp(): Promise<void> {
  setState('standby', { lastError: 'Another server instance is handling WhatsApp; this one is on standby.' })
  while (!(await acquireLock())) {
    await new Promise((r) => setTimeout(r, 15_000).unref())
  }
  setState('disconnected', { lastError: null })
  if (await hasSession()) {
    alerter.expect(true) // a saved session should come back; alert if it doesn't
    connect().catch((err) => setState('disconnected', { lastError: (err as Error).message }))
  }
  startSenderLoop(baileysTransport).catch((err) => console.error('[whatsapp] sender stopped', err))
  console.log('[whatsapp] sender started (this instance holds the WhatsApp lock)')
}
