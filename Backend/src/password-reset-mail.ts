import nodemailer from 'nodemailer'

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Falta configurar ${name}.`)
  return value
}

export function isPasswordResetEmailConfigured(): boolean {
  const requiredSettings = ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_FROM', 'PUBLIC_APP_URL']
  if (requiredSettings.some((name) => !process.env[name]?.trim())) return false

  const port = Number(process.env.SMTP_PORT)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false
  if (process.env.SMTP_SECURE && !['true', 'false'].includes(process.env.SMTP_SECURE.trim())) return false

  try {
    const appUrl = new URL(process.env.PUBLIC_APP_URL!)
    return process.env.NODE_ENV !== 'production' || appUrl.protocol === 'https:'
  } catch {
    return false
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]!)
}

export async function sendPasswordResetEmail(
  recipient: string,
  name: string,
  token: string,
): Promise<void> {
  const port = Number(requiredEnv('SMTP_PORT'))
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('SMTP_PORT debe ser un puerto válido.')
  }

  const appUrl = new URL(requiredEnv('PUBLIC_APP_URL'))
  if (appUrl.protocol !== 'https:' && process.env.NODE_ENV === 'production') {
    throw new Error('PUBLIC_APP_URL debe usar HTTPS en producción.')
  }
  appUrl.pathname = '/'
  appUrl.search = ''
  appUrl.hash = ''
  appUrl.hash = new URLSearchParams({ resetToken: token }).toString()

  const transporter = nodemailer.createTransport({
    host: requiredEnv('SMTP_HOST'),
    port,
    secure: process.env.SMTP_SECURE === 'true',
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
    auth: {
      user: requiredEnv('SMTP_USER'),
      pass: requiredEnv('SMTP_PASSWORD'),
    },
  })

  const safeName = escapeHtml(name)
  await transporter.sendMail({
    from: requiredEnv('SMTP_FROM'),
    to: recipient,
    subject: 'Restablece tu contraseña de BS Bike Store',
    text: `Hola ${name},\n\nRecibimos una solicitud para restablecer tu contraseña. Abre este enlace dentro de los próximos 15 minutos:\n${appUrl.toString()}\n\nSi no solicitaste el cambio, ignora este correo.`,
    html: `<p>Hola ${safeName},</p><p>Recibimos una solicitud para restablecer tu contraseña. El enlace vence en 15 minutos.</p><p><a href="${appUrl.toString()}">Restablecer contraseña</a></p><p>Si no solicitaste el cambio, ignora este correo.</p>`,
  })
}
