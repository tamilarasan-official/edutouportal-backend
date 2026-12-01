/**
 * What to do when the WhatsApp connection closes, by Baileys' status code.
 * Kept separate from the socket code so it can be tested on its own.
 *
 *   reconnect  try again after `delayMs`
 *   stop       stay disconnected until an admin clicks Reconnect
 *   rescan     the session is gone or invalid: clear it, show a new QR on Connect
 */

export type CloseAction =
  | { action: 'reconnect'; delayMs: number; message: string | null }
  | { action: 'stop'; message: string }
  | { action: 'rescan'; message: string }

export const CODES = {
  connectionClosed: 428,
  connectionLost: 408,
  connectionReplaced: 440,
  loggedOut: 401,
  badSession: 500,
  restartRequired: 515,
  multideviceMismatch: 411,
  forbidden: 403,
  unavailableService: 503,
} as const

export function decideOnClose(code: number | undefined, attempt: number): CloseAction {
  switch (code) {
    case CODES.restartRequired:
      // WhatsApp asks for this right after linking; reconnect straight away.
      return { action: 'reconnect', delayMs: 1000, message: null }
    case CODES.loggedOut:
      return { action: 'rescan', message: 'This device was unlinked from the phone. Click Connect and scan the new QR code.' }
    case CODES.badSession:
    case CODES.multideviceMismatch:
      return { action: 'rescan', message: 'The WhatsApp session is no longer valid. Click Connect and scan the new QR code.' }
    case CODES.forbidden:
      return {
        action: 'stop',
        message: 'WhatsApp refused this session (403). The number may be restricted. Check WhatsApp on the phone, then click Reconnect.',
      }
    case CODES.connectionReplaced:
      // Another session with the same login took over (a second server
      // instance, or a deploy overlap). Retrying would just fight it.
      return {
        action: 'stop',
        message: 'Another session took over this WhatsApp login (for example a second server instance during a deploy). Click Reconnect.',
      }
    default: {
      // Network blips, service unavailable, timeouts: back off 5 s, 10 s … up to 60 s.
      const delayMs = Math.min(60_000, 5000 * 2 ** Math.min(Math.max(attempt - 1, 0), 4))
      return { action: 'reconnect', delayMs, message: code ? `Connection closed (code ${code}); retrying.` : 'Connection lost; retrying.' }
    }
  }
}
