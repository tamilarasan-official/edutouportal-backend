import { config } from '../config.js'

/**
 * Email bodies for enrolments. Every value from a form or the CMS is escaped
 * before it goes into HTML.
 */

export interface EnrolmentDetails {
  id: string
  name: string
  email: string
  whatsapp: string
  profession: string
  city: string
  programmeTitle: string
  programmeType: string | null
  schedule: { date: string; time: string; duration: string; mode: string; language: string } | null
  price: string
  whatsappGroupUrl: string
  emailNote: string
  programmePageUrl: string | null
  source: string
  /** "Paid ₹99 · Razorpay ref pay_…", "Pending", "" when no payment applies. */
  payment: string
  createdAt: Date
}

export interface RenderedEmail {
  subject: string
  html: string
  text: string
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

/** "{name}" / "{programme}" / "{whatsapp}" placeholders. */
export function fill(template: string, d: Pick<EnrolmentDetails, 'name' | 'programmeTitle' | 'whatsappGroupUrl'>): string {
  return template
    .replace(/\{name\}/g, d.name)
    .replace(/\{programme\}/g, d.programmeTitle)
    .replace(/\{whatsapp\}/g, d.whatsappGroupUrl)
}

const BRAND = '#ff5e00'

function layout(title: string, body: string): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:#f4f4f5;font-family:Arial,Helvetica,sans-serif;color:#18181b">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:24px 12px">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;overflow:hidden">
<tr><td style="background:#171717;padding:20px 28px;color:#ffffff;font-size:20px;font-weight:bold">edutou<span style="color:${BRAND}">.</span></td></tr>
<tr><td style="padding:28px">${body}</td></tr>
<tr><td style="padding:16px 28px;background:#fafafa;color:#71717a;font-size:12px;line-height:1.5">
Edutou Skill Academy · <a href="${esc(config.SITE_URL)}" style="color:#71717a">${esc(config.SITE_URL.replace(/^https?:\/\//, ''))}</a>
</td></tr>
</table></td></tr></table></body></html>`
}

function rows(items: [string, string][]): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px">${items
    .filter(([, v]) => v)
    .map(
      ([k, v]) =>
        `<tr><td style="padding:8px 0;color:#71717a;width:38%;vertical-align:top;border-bottom:1px solid #f1f1f1">${esc(k)}</td><td style="padding:8px 0;font-weight:bold;border-bottom:1px solid #f1f1f1">${esc(v)}</td></tr>`
    )
    .join('')}</table>`
}

function button(href: string, label: string, color = BRAND): string {
  return `<p style="margin:22px 0"><a href="${esc(href)}" style="display:inline-block;background:${color};color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px">${esc(label)}</a></p>`
}

function scheduleRows(d: EnrolmentDetails): [string, string][] {
  const s = d.schedule
  return [
    ['Programme', d.programmeTitle],
    ['Type', d.programmeType ?? ''],
    ['Date', s?.date ?? ''],
    ['Time', s?.time ?? ''],
    ['Duration', s?.duration ?? ''],
    ['Mode', s?.mode ?? ''],
    ['Language', s?.language ?? ''],
    ['Fee', d.price],
    ['Payment', d.payment],
  ]
}

export function confirmationEmail(
  d: EnrolmentDetails,
  settings: { confirmationSubject: string; confirmationIntro: string; confirmationSignoff: string }
): RenderedEmail {
  const subject = fill(settings.confirmationSubject, d) || `Your registration for ${d.programmeTitle} is confirmed`
  const intro = fill(settings.confirmationIntro, d)
  const html = layout(
    subject,
    `<h1 style="margin:0 0 8px;font-size:22px">Registration successful 🎉</h1>
<p style="margin:0 0 12px;font-size:15px;line-height:1.6">Hi ${esc(d.name)},</p>
<p style="margin:0 0 12px;font-size:15px;line-height:1.6">${esc(intro)}</p>
${rows(scheduleRows(d))}
${d.emailNote ? `<p style="margin:0 0 12px;font-size:15px;line-height:1.6">${esc(d.emailNote).replace(/\n/g, '<br>')}</p>` : ''}
${
  d.whatsappGroupUrl
    ? `<p style="margin:16px 0 0;font-size:15px;line-height:1.6">Join the WhatsApp group for updates and joining details:</p>${button(d.whatsappGroupUrl, 'Join the WhatsApp group', '#25D366')}`
    : ''
}
${d.programmePageUrl ? `<p style="margin:0 0 12px;font-size:14px"><a href="${esc(d.programmePageUrl)}" style="color:${BRAND}">View programme details</a></p>` : ''}
<p style="margin:20px 0 0;font-size:15px;line-height:1.6">${esc(settings.confirmationSignoff).replace(/\n/g, '<br>')}</p>`
  )
  const text = [
    `Hi ${d.name},`,
    '',
    intro,
    '',
    ...scheduleRows(d)
      .filter(([, v]) => v)
      .map(([k, v]) => `${k}: ${v}`),
    ...(d.emailNote ? ['', d.emailNote] : []),
    ...(d.whatsappGroupUrl ? ['', `Join the WhatsApp group: ${d.whatsappGroupUrl}`] : []),
    ...(d.programmePageUrl ? ['', `Programme details: ${d.programmePageUrl}`] : []),
    '',
    settings.confirmationSignoff,
  ].join('\n')
  return { subject, html, text }
}

export function teamEmail(d: EnrolmentDetails): RenderedEmail {
  const subject = `New enrolment: ${d.name} for ${d.programmeTitle}`
  const adminUrl = `${config.ADMIN_URL.replace(/\/+$/, '')}/enrolments`
  const wa = `https://wa.me/${d.whatsapp.replace(/\D/g, '')}`
  const details: [string, string][] = [
    ['Name', d.name],
    ['Email', d.email],
    ['WhatsApp', d.whatsapp],
    ['Profession', d.profession],
    ['City', d.city],
    ['Programme', d.programmeTitle],
    ['Type', d.programmeType ?? ''],
    ['Date', d.schedule?.date ?? ''],
    ['Fee', d.price],
    ['Payment', d.payment],
    ['Source', d.source],
    ['Received', d.createdAt.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) + ' IST'],
  ]
  const html = layout(
    subject,
    `<h1 style="margin:0 0 8px;font-size:20px">New enrolment</h1>
<p style="margin:0;font-size:15px">${esc(d.name)} enrolled for <strong>${esc(d.programmeTitle)}</strong>.</p>
${rows(details)}
${button(adminUrl, 'Open in admin')}
<p style="margin:0;font-size:14px"><a href="${esc(wa)}" style="color:#128C7E">Message ${esc(d.name)} on WhatsApp</a> · <a href="mailto:${esc(d.email)}" style="color:${BRAND}">Reply by email</a></p>`
  )
  const text = [
    `New enrolment: ${d.name} for ${d.programmeTitle}`,
    '',
    ...details.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`),
    '',
    `Admin: ${adminUrl}`,
    `WhatsApp: ${wa}`,
  ].join('\n')
  return { subject, html, text }
}

export interface WhatsAppAlert {
  reason: string
  number: string | null
  /** When it went down, IST text. */
  at: string
  waiting: number
  adminUrl: string
}

const fact = (k: string, v: string) =>
  `<tr><td style="padding:6px 12px 6px 0;color:#71717a;font-size:14px;white-space:nowrap">${esc(k)}</td><td style="padding:6px 0;font-size:14px">${esc(v)}</td></tr>`

/** To the team: WhatsApp stopped sending and needs a look. */
export function whatsappDownEmail(a: WhatsAppAlert): RenderedEmail {
  const subject = '⚠️ WhatsApp disconnected: messages are not being sent'
  const html = layout(
    subject,
    `<h1 style="margin:0 0 8px;font-size:20px">WhatsApp is disconnected</h1>
<p style="margin:0;font-size:15px;line-height:1.6">Enrolment messages are waiting and will not go out until WhatsApp is connected again.</p>
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:18px 0 0">
${fact('Reason', a.reason)}
${fact('Number', a.number ? `+${a.number}` : 'Not known')}
${fact('Since', a.at)}
${fact('Messages waiting', String(a.waiting))}
</table>
<p style="margin:18px 0 0;font-size:15px;line-height:1.6">Open the WhatsApp page in admin. Click <b>Reconnect now</b>; if it asks for a QR code, click <b>Reset &amp; scan again</b> and scan it from the phone (WhatsApp → Linked devices).</p>
${button(a.adminUrl, 'Open WhatsApp in admin')}`
  )
  const text = [
    'WhatsApp is disconnected. Enrolment messages are waiting and will not go out until it is connected again.',
    '',
    `Reason: ${a.reason}`,
    `Number: ${a.number ? `+${a.number}` : 'Not known'}`,
    `Since: ${a.at}`,
    `Messages waiting: ${a.waiting}`,
    '',
    `Open WhatsApp in admin: ${a.adminUrl}`,
    'Click "Reconnect now"; if it asks for a QR code, click "Reset & scan again" and scan it from the phone (WhatsApp > Linked devices).',
  ].join('\n')
  return { subject, html, text }
}

/** To the team: WhatsApp is connected again after an alert. */
export function whatsappBackEmail(a: Pick<WhatsAppAlert, 'number' | 'at' | 'waiting' | 'adminUrl'>): RenderedEmail {
  const subject = '✅ WhatsApp is connected again'
  const html = layout(
    subject,
    `<h1 style="margin:0 0 8px;font-size:20px">WhatsApp is back</h1>
<p style="margin:0;font-size:15px;line-height:1.6">Connected${a.number ? ` as +${esc(a.number)}` : ''} at ${esc(a.at)}. ${a.waiting ? `${a.waiting} waiting message${a.waiting === 1 ? '' : 's'} will now go out slowly.` : 'Nothing is waiting.'}</p>
${button(a.adminUrl, 'Open WhatsApp in admin', '#25D366')}`
  )
  const text = `WhatsApp is connected again${a.number ? ` as +${a.number}` : ''} at ${a.at}. ${a.waiting} message(s) waiting.\n${a.adminUrl}`
  return { subject, html, text }
}

/** One-off invite to people who only sent a general enquiry: come enrol. */
export function enquiryNudgeEmail(name: string): RenderedEmail {
  const subject = 'You enquired with Edutou — here are our programmes'
  const programmes = `${config.SITE_URL.replace(/\/+$/, '')}/programmes`
  const hi = name ? esc(name.split(' ')[0]!) : 'there'
  const html = layout(
    subject,
    `<h1 style="margin:0 0 8px;font-size:22px">Thanks for your interest in Edutou</h1>
<p style="margin:0 0 12px;font-size:15px;line-height:1.6">Hi ${hi},</p>
<p style="margin:0 0 12px;font-size:15px;line-height:1.6">You reached out through our enquiry form but haven't enrolled in a programme yet. Our workshops and bootcamps are filling up fast — take a look and grab your seat.</p>
${button(programmes, 'See programmes & enrol')}
<p style="margin:16px 0 0;font-size:15px;line-height:1.6">Questions? Just reply to this email and our team will help.</p>`
  )
  const text = [
    `Hi ${name ? name.split(' ')[0] : 'there'},`,
    '',
    "You reached out through our enquiry form but haven't enrolled in a programme yet. Our workshops and bootcamps are filling up fast — take a look and grab your seat.",
    '',
    `See programmes & enrol: ${programmes}`,
    '',
    'Questions? Just reply to this email and our team will help.',
  ].join('\n')
  return { subject, html, text }
}

export interface CertificateMail {
  name: string
  programme: string
  certificateId: string
  downloadUrl: string
  attached: boolean
  subjectTemplate?: string
  bodyTemplate?: string
}

/** A participant's certificate: a secure download link, optionally with the PDF attached. */
export function certificateEmail(c: CertificateMail): RenderedEmail {
  const first = c.name ? c.name.split(' ')[0]! : 'there'
  const subject = (c.subjectTemplate && c.subjectTemplate.trim() ? c.subjectTemplate : `Your ${c.programme || 'Edutou'} certificate`)
    .replace(/\{name\}/g, c.name)
    .replace(/\{programme\}/g, c.programme)
  const intro = (c.bodyTemplate && c.bodyTemplate.trim()
    ? c.bodyTemplate
    : `Hi {name}, congratulations on completing {programme}! Your certificate is ready.`
  )
    .replace(/\{name\}/g, c.name || first)
    .replace(/\{programme\}/g, c.programme || 'your programme')
  const html = layout(
    subject,
    `<h1 style="margin:0 0 8px;font-size:22px">Your certificate is ready 🎓</h1>
<p style="margin:0 0 12px;font-size:15px;line-height:1.6">${esc(intro).replace(/\n/g, '<br>')}</p>
${rows([
  ['Certificate ID', c.certificateId],
  ['Programme', c.programme],
])}
<p style="margin:0 0 12px;font-size:15px;line-height:1.6">${c.attached ? 'Your certificate is attached as a PDF. You can also view and download it online:' : 'View and download your certificate here:'}</p>
${button(c.downloadUrl, 'View your certificate')}
<p style="margin:16px 0 0;font-size:14px;line-height:1.6">Anyone can confirm it is genuine at ${esc(config.SITE_URL.replace(/^https?:\/\//, ''))}/verify-certificate using the ID above.</p>`
  )
  const text = [
    `Hi ${c.name || first},`,
    '',
    intro,
    '',
    `Certificate ID: ${c.certificateId}`,
    `Programme: ${c.programme}`,
    '',
    `${c.attached ? 'Your certificate is attached. You can also view it online: ' : 'View and download: '}${c.downloadUrl}`,
    '',
    `Verify it at ${config.SITE_URL.replace(/^https?:\/\//, '')}/verify-certificate`,
  ].join('\n')
  return { subject, html, text }
}

export function testEmail(): RenderedEmail {
  const subject = 'Edutou email test'
  return {
    subject,
    html: layout(subject, `<h1 style="margin:0 0 8px;font-size:20px">Email is working ✅</h1><p style="font-size:15px;line-height:1.6">This test was sent from admin.edutou.in. Enrolment confirmations and team notifications will be sent from this address.</p>`),
    text: 'Email is working. This test was sent from admin.edutou.in.',
  }
}
