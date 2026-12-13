import { randomBytes } from 'node:crypto'
import type { Readable } from 'node:stream'
import { storage } from '../storage/index.js'

/**
 * File storage for certificates: template files and generated PDFs live in the
 * `certificates` logical bucket (the S3 driver keeps it under one real bucket).
 * Nothing here is public; files are served only through the admin download
 * routes or a participant's magic link.
 */
export const CERT_BUCKET = 'certificates'

export async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const c of stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array))
  return Buffer.concat(chunks)
}

export async function putCertFile(key: string, bytes: Buffer, contentType: string): Promise<void> {
  await storage().put(CERT_BUCKET, key, bytes, contentType)
}

export async function getCertFile(key: string): Promise<Buffer | null> {
  const obj = await storage().get(CERT_BUCKET, key)
  return obj ? readAll(obj.stream) : null
}

export async function deleteCertFile(key: string): Promise<void> {
  await storage().delete(CERT_BUCKET, key).catch(() => {})
}

/** A hard-to-guess token for a participant's private download link. */
export function downloadToken(): string {
  return randomBytes(24).toString('base64url')
}

export const templateKey = (id: string, ext: string) => `templates/${id}.${ext}`
export const certPdfKey = (id: string) => `pdf/${id}.pdf`
