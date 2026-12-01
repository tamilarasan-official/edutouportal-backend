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
  /** WhatsApp refused the connection, typically for an outdated client version. */
  connectionFailure: 405,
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
    case CODES.connectionFailure:
      // Usually an outdated WhatsApp Web version; each attempt looks up the
      // current one, so retry a few times, then stop rather than loop.
      if (attempt <= 3) {
        return { action: 'reconnect', delayMs: 5000 * attempt, message: 'WhatsApp refused the connection (405); retrying with the current WhatsApp Web version.' }
      }
      return {
        action: 'stop',
        message:
          'WhatsApp keeps refusing the connection (405). Click Reset & scan again to link the number afresh. If that also fails, the WhatsApp library needs an update.',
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
