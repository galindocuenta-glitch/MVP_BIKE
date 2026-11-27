import { Router, type NextFunction, type Request, type Response } from 'express'
import { rateLimit } from 'express-rate-limit'
import bcrypt from 'bcryptjs'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { z } from 'zod'
import { createToken, optionalAuth, requireAdmin, requireAuth, type AuthUser } from './auth.js'
import { pool } from './db.js'
import { isPasswordResetEmailConfigured, sendPasswordResetEmail } from './password-reset-mail.js'

export const router = Router()

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

const asyncRoute = (handler: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => {
    void handler(req, res).catch(next)
  }

const registerSchema = z.object({
  name: z.string().trim().min(1, 'El nombre es obligatorio.').max(120, 'El nombre no puede superar 120 caracteres.'),
  email: z.string().trim().email('El correo ya está registrado o no tiene formato válido.').max(190, 'El correo no puede superar 190 caracteres.'),
  phone: z.string().regex(/^\d{10}$/, 'El teléfono debe tener 10 dígitos numéricos.'),
  password: z.string().min(8, 'La contraseña debe tener mínimo 8 caracteres.').max(72, 'La contraseña no puede superar 72 caracteres.'),
  termsAccepted: z.literal(true, { error: 'Debes aceptar los términos y la política de privacidad.' }),
})

const passwordResetRequestSchema = z.object({
  email: z.string().trim().email().max(190),
})

const passwordResetSchema = z.object({
  token: z.string().regex(/^[a-f0-9]{64}$/i),
  password: z.string()
    .min(12, 'La contraseña debe tener al menos 12 caracteres.')
    .max(72, 'La contraseña no puede superar 72 caracteres.')
    .regex(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).+$/, 'Usa mayúsculas, minúsculas, un número y un símbolo.')
    .refine((value) => Buffer.byteLength(value, 'utf8') <= 72, 'La contraseña supera el tamaño máximo permitido.'),
})

const productSpecsSchema = z.preprocess((value) => {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}, z.array(z.object({
  label: z.string().trim().min(1, 'La propiedad es obligatoria.').max(120, 'La propiedad no puede superar 120 caracteres.'),
  value: z.string().trim().min(1, 'El valor es obligatorio.').max(300, 'El valor no puede superar 300 caracteres.'),
})).max(40).superRefine((specs, context) => {
  const labels = new Set<string>()
  specs.forEach((spec, index) => {
    const key = spec.label.toLocaleLowerCase('es')
    if (labels.has(key)) {
      context.addIssue({ code: 'custom', path: [index, 'label'], message: 'No repitas propiedades en las especificaciones.' })
    }
    labels.add(key)
  })
}))

const isAllowedProductImage = (value: string | null | undefined): boolean => {
  if (value == null || value === '' || value.startsWith('data:image/')) return true
  if (value.startsWith('/') && !value.startsWith('//')) return true
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && Boolean(url.hostname)
  } catch {
    return false
  }
}

const productSchema = z.object({
  name: z.string().trim().min(2, 'El nombre debe tener al menos 2 caracteres.').max(180, 'El nombre no puede superar 180 caracteres.'),
  category: z.string().trim().min(2, 'La categoría es obligatoria.').max(80, 'La categoría no puede superar 80 caracteres.'),
  price: z.preprocess(
    (value) => typeof value === 'string' && value.trim() !== '' ? Number(value) : value,
    z.number().int('El precio debe ser un número entero.').min(1, 'El precio debe ser mayor que cero.').max(Number.MAX_SAFE_INTEGER, 'El precio supera el máximo permitido.'),
  ),
  stock: z.preprocess(
    (value) => typeof value === 'string' && value.trim() !== '' ? Number(value) : value,
    z.number().int('El inventario debe ser un número entero.').min(0, 'El inventario no puede ser negativo.').max(4_294_967_295, 'El inventario supera el máximo permitido.'),
  ),
  description: z.string().trim().max(5000, 'La descripción no puede superar 5.000 caracteres.').default(''),
  imageUrl: z.preprocess(
    (value) => typeof value === 'string' && value.trim() === '' ? null : value,
    z.string().trim().max(900_000, 'La URL o imagen supera el tamaño permitido.').nullable().optional()
    .refine(isAllowedProductImage, 'La imagen debe ser una URL HTTP/HTTPS válida o una imagen local existente.'),
  ),
  gallery: z.array(z.string().trim().max(1000, 'Cada imagen de galería no puede superar 1.000 caracteres.')).max(20).default([]),
  specs: productSpecsSchema.default([]),
  badge: z.string().trim().max(80).nullable().optional(),
  active: z.boolean().default(true),
})

const orderSchema = z.object({
  items: z.array(z.object({ productId: z.number().int().positive(), quantity: z.number().int().min(1).max(20) })).min(1).max(50),
  paymentMethod: z.literal('cash').default('cash'),
  paymentPoint: z.enum(['efecty', 'baloto', 'superpagos', 'tienda']).default('efecty'),
  shipping: z.object({
    name: z.string().trim().min(2).max(120),
    phone: z.string().trim().min(7).max(30),
    department: z.string().trim().min(2).max(100),
    city: z.string().trim().min(2).max(100),
    address: z.string().trim().min(5).max(240),
    notes: z.string().trim().max(500).optional(),
  }),
})

function parseWishlistProductIds(value: unknown): number[] {
  let parsed = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value) as unknown
    } catch {
      throw new HttpError(500, 'La lista de deseos guardada no tiene un formato válido.')
    }
  }
  const result = z.array(z.number().int().positive().refine(Number.isSafeInteger)).safeParse(parsed)
  if (!result.success) throw new HttpError(500, 'La lista de deseos guardada no tiene un formato válido.')
  return result.data
}

function toSafeAmount(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new HttpError(400, 'El total del pedido supera el monto permitido.')
  }
  return Number(value)
}

function calculateDiscountedUnitPrice(price: number | string, discount: number): number {
  const amount = (BigInt(price) * BigInt(100 - discount) + 50n) / 100n
  return toSafeAmount(amount)
}

function calculateTax(subtotal: bigint, taxRatePercent: number): bigint {
  const rate = BigInt(taxRatePercent)
  return (subtotal * rate + 50n) / 100n
}

function toOrderStatus(status: string): string {
  if (status === 'paid') return 'processing'
  if (status === 'fulfilled') return 'delivered'
  return status
}

const wishlistSchema = z.object({
  productId: z.number().int().positive(),
  action: z.enum(['toggle', 'add']).default('toggle'),
})

const cartSyncSchema = z.object({
  items: z.array(z.object({
    productId: z.number().int().positive(),
    quantity: z.number().int().min(1).max(20),
  })).max(50).refine(
    (items) => new Set(items.map((item) => item.productId)).size === items.length,
    'No se permiten productos duplicados en el carrito.',
  ),
})

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false })
const forgotPasswordLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: 'draft-7', legacyHeaders: false })
const resetPasswordLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: 'draft-7', legacyHeaders: false })
const appointmentLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false })
const chatLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 40, standardHeaders: 'draft-7', legacyHeaders: false })
const chatSessionIdSchema = z.string().uuid()
const sessionCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  path: '/api',
}
const activeOfferJoin = `
  LEFT JOIN offers active_offer ON active_offer.id = p.offer_id
    AND active_offer.active = 1 AND active_offer.valid_from <= CURRENT_DATE()
    AND (active_offer.valid_until IS NULL OR active_offer.valid_until >= CURRENT_DATE())
`

router.get('/health', asyncRoute(async (_req, res) => {
  await pool.query('SELECT 1')
  res.json({ status: 'ok', database: 'connected' })
}))

const chatOwnershipError = () => new HttpError(403, 'No tienes acceso a esta conversación.')

async function ensureGuestChatSession(
  connection: Awaited<ReturnType<typeof pool.getConnection>>,
  sessionId: string,
): Promise<void> {
  const [sessions] = await connection.execute<(RowDataPacket & { userId: number | null })[]>(
    'SELECT user_id AS userId FROM chat_sessions WHERE session_id = ? FOR UPDATE',
    [sessionId],
  )
  const session = sessions[0]
  if (!session) {
    await connection.execute(
      'INSERT INTO chat_sessions (session_id, user_id) VALUES (?, ?)',
      [sessionId, null],
    )
    return
  }
  if (session.userId !== null) throw chatOwnershipError()
}

/** Returns the single chat session that belongs to an authenticated user. */
async function getOrCreateUserChatSession(
  connection: Awaited<ReturnType<typeof pool.getConnection>>,
  userId: number,
): Promise<string> {
  const [sessions] = await connection.execute<(RowDataPacket & { sessionId: string })[]>(
    'SELECT session_id AS sessionId FROM chat_sessions WHERE user_id = ? LIMIT 1 FOR UPDATE',
    [userId],
  )
  if (sessions[0]) return sessions[0].sessionId

  const sessionId = randomUUID()
  await connection.execute(
    'INSERT INTO chat_sessions (session_id, user_id) VALUES (?, ?)',
    [sessionId, userId],
  )
  return sessionId
}

/**
 * Authenticated requests never trust the browser-provided session id: they
 * always resolve to the canonical session owned by the current account.
 */
async function resolveChatSession(
  connection: Awaited<ReturnType<typeof pool.getConnection>>,
  requestedSessionId: string,
  userId: number | null,
): Promise<string> {
  if (userId !== null) return getOrCreateUserChatSession(connection, userId)
  await ensureGuestChatSession(connection, requestedSessionId)
  return requestedSessionId
}

async function getChatReply(
  connection: Awaited<ReturnType<typeof pool.getConnection>>,
  message: string,
  userId: number | null,
): Promise<{ message: string; offerEscalation: boolean }> {
  const query = message.toLocaleLowerCase('es-CO')
  if (/ver bicicletas|bicicletas disponibles|cat[aá]logo/.test(query)) {
    const [products] = await connection.execute<(RowDataPacket & { name: string; price: number; category: string })[]>(
      'SELECT name, price, category FROM products WHERE active = 1 ORDER BY sold_count DESC, name LIMIT 8',
    )
    if (!products.length) return { message: 'Por ahora no hay bicicletas disponibles en el catálogo.', offerEscalation: false }
    const catalog = products.map((product) =>
      `• ${product.name} (${product.category}): $${Number(product.price).toLocaleString('es-CO')} COP`
    ).join('\n')
    return { message: `Estas son algunas bicicletas disponibles:\n${catalog}\n\nPuedes ver el catálogo completo en la tienda.`, offerEscalation: false }
  }
  if (/agendar taller|cita de taller|servicio de taller/.test(query)) {
    return { message: 'Para reservar una revisión, abre “Servicios de taller” en la tienda, elige el servicio y completa el formulario con la fecha que prefieras.', offerEscalation: false }
  }
  if (/precio|precios|cu[aá]nto|cuesta|bicicleta|bici/.test(query) && /precio|precios|cu[aá]nto|cuesta/.test(query)) {
    const [products] = await connection.execute<(RowDataPacket & { name: string; price: number; category: string })[]>(
      'SELECT name, price, category FROM products WHERE active = 1 ORDER BY sold_count DESC, name LIMIT 8',
    )
    if (!products.length) return { message: 'Por ahora no hay bicicletas disponibles en el catálogo. ¿Quieres que te comunique con un asesor?', offerEscalation: true }
    const catalog = products.map((product) =>
      `• ${product.name} (${product.category}): $${Number(product.price).toLocaleString('es-CO')} COP`
    ).join('\n')
    return { message: `Estos son algunos productos disponibles y sus precios actuales:\n${catalog}\n\n¿Buscas una bicicleta específica?`, offerEscalation: true }
  }
  if (/pedido|compra|env[ií]o|estado/.test(query)) {
    if (userId === null) {
      return { message: 'Para consultar tus pedidos, inicia sesión y abre “Mis pedidos” desde el menú de tu cuenta. Así protegemos la información de tus compras.', offerEscalation: true }
    }
    const [orders] = await connection.execute<(RowDataPacket & { id: number; status: string; createdAt: string })[]>(
      "SELECT id, status, created_at AS createdAt FROM orders WHERE user_id = ? AND status <> 'cart' ORDER BY created_at DESC LIMIT 5",
      [userId],
    )
    if (!orders.length) return { message: 'No encuentro pedidos asociados a tu cuenta todavía. Si necesitas ayuda, puedo avisar a un asesor.', offerEscalation: true }
    const labels: Record<string, string> = {
      pending: 'Pendiente', paid: 'Confirmado · en preparación',
      fulfilled: 'Entregado', cancelled: 'Cancelado',
    }
    const summary = orders.map((order) =>
      `• Pedido #${order.id}: ${labels[order.status] ?? order.status} · ${new Date(order.createdAt).toLocaleDateString('es-CO')}`
    ).join('\n')
    return { message: `Estos son tus pedidos recientes:\n${summary}`, offerEscalation: false }
  }
  if (/taller|mantenimiento|reparaci[oó]n|ensamble|cita|agend/.test(query)) {
    return {
      message: 'En el taller ofrecemos mantenimiento general, ensamble personalizado y reparación. Puedes ver los servicios y solicitar una cita en la sección “Taller y Servicios”.',
      offerEscalation: true,
    }
  }
  if (/repuesto|repuestos|parte|llanta|c[aá]mara|freno|transmisi[oó]n/.test(query)) {
    return {
      message: 'Tenemos repuestos y partes para bicicletas; la compatibilidad depende del modelo y sus componentes. Cuéntame qué bicicleta tienes y qué pieza buscas, o puedo avisar a un asesor.',
      offerEscalation: true,
    }
  }
  if (/pago|pagos|efecty|baloto|superpagos|tienda/.test(query)) {
    return {
      message: 'Actualmente puedes realizar el pago en efectivo mediante Efecty, Baloto, Superpagos o en tienda. El pedido queda confirmado y el pago pendiente hasta recibirlo.',
      offerEscalation: true,
    }
  }
  if (/hola|buenos d[ií]as|buenas tardes|buenas noches/.test(query)) {
    return { message: '¡Hola! Soy el asistente de Bike Store. Puedo ayudarte con bicicletas y precios, pedidos, repuestos, pagos o citas de taller. ¿Qué necesitas?', offerEscalation: false }
  }
  return {
    message: 'Puedo orientarte sobre bicicletas y precios, pedidos, repuestos, pagos y servicios de taller. Si prefieres atención personalizada, puedo enviar tu solicitud a un asesor.',
    offerEscalation: true,
  }
}

const chatMessageSchema = z.object({
  sessionId: chatSessionIdSchema,
  message: z.string().trim().min(1).max(2000),
})

router.post('/chat/session', chatLimiter, optionalAuth, asyncRoute(async (req, res) => {
  if (!req.user) throw new HttpError(401, 'Debes iniciar sesión para acceder a tu conversación.')
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const sessionId = await getOrCreateUserChatSession(connection, req.user.id)
    await connection.commit()
    res.json({ sessionId })
  } catch (error) {
    await connection.rollback()
    throw error
  } finally {
    connection.release()
  }
}))

router.post(['/chat', '/chat/message'], chatLimiter, optionalAuth, asyncRoute(async (req, res) => {
  const input = chatMessageSchema.parse(req.body)
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const sessionId = await resolveChatSession(connection, input.sessionId, req.user?.id ?? null)
    const [userResult] = await connection.execute<ResultSetHeader>(
      'INSERT INTO chat_messages (session_id, sender, message) VALUES (?, ?, ?)',
      [sessionId, 'user', input.message],
    )
    const reply = await getChatReply(connection, input.message, req.user?.id ?? null)
    const [assistantResult] = await connection.execute<ResultSetHeader>(
      'INSERT INTO chat_messages (session_id, sender, message) VALUES (?, ?, ?)',
      [sessionId, 'assistant', reply.message],
    )
    await connection.commit()
    res.status(201).json({
      sessionId,
      userMessage: { id: userResult.insertId, sender: 'user', message: input.message, createdAt: new Date().toISOString() },
      assistantMessage: { id: assistantResult.insertId, sender: 'assistant', message: reply.message, createdAt: new Date().toISOString() },
      offerEscalation: reply.offerEscalation,
    })
  } catch (error) {
    try {
      await connection.rollback()
    } catch (rollbackError) {
      console.error('No fue posible revertir la transacción del chat.', rollbackError)
    }
    throw error
  } finally {
    connection.release()
  }
}))

router.get('/chat/history/:sessionId', chatLimiter, optionalAuth, asyncRoute(async (req, res) => {
  const requestedSessionId = chatSessionIdSchema.parse(req.params.sessionId)
  let sessionId = requestedSessionId
  if (req.user) {
    const [ownedSessions] = await pool.execute<(RowDataPacket & { sessionId: string })[]>(
      'SELECT session_id AS sessionId FROM chat_sessions WHERE user_id = ? LIMIT 1',
      [req.user.id],
    )
    if (!ownedSessions[0]) {
      res.json({ sessionId: requestedSessionId, items: [] })
      return
    }
    sessionId = ownedSessions[0].sessionId
  }
  const [sessions] = await pool.execute<(RowDataPacket & { userId: number | null })[]>(
    'SELECT user_id AS userId FROM chat_sessions WHERE session_id = ? LIMIT 1',
    [sessionId],
  )
  const session = sessions[0]
  if (!session) {
    res.json({ items: [] })
    return
  }
  if (session.userId !== null && session.userId !== (req.user?.id ?? null)) throw chatOwnershipError()
  const [messages] = await pool.execute<RowDataPacket[]>(
    `SELECT id, sender, message, created_at AS createdAt
     FROM chat_messages WHERE session_id = ? ORDER BY id DESC LIMIT 200`,
    [sessionId],
  )
  res.json({ sessionId, items: messages.reverse() })
}))

router.get('/admin/chats', requireAuth, requireAdmin, asyncRoute(async (_req, res) => {
  const [sessions] = await pool.execute<RowDataPacket[]>(`
    SELECT
      cs.session_id AS sessionId,
      cs.user_id AS userId,
      COALESCE(u.name, cs.contact_name) AS contactName,
      COALESCE(u.email, cs.contact_email) AS contactEmail,
      COALESCE(NULLIF(u.phone, ''), cs.contact_phone) AS contactPhone,
      cs.escalation_requested AS escalationRequested,
      cs.escalation_request AS escalationRequest,
      cs.created_at AS createdAt,
      cs.updated_at AS updatedAt,
      (SELECT cm.message FROM chat_messages cm WHERE cm.session_id = cs.session_id ORDER BY cm.id DESC LIMIT 1) AS latestMessage,
      (SELECT cm.created_at FROM chat_messages cm WHERE cm.session_id = cs.session_id ORDER BY cm.id DESC LIMIT 1) AS latestMessageAt,
      (SELECT COUNT(*) FROM chat_messages cm WHERE cm.session_id = cs.session_id) AS messageCount
    FROM chat_sessions cs
    LEFT JOIN users u ON u.id = cs.user_id
    ORDER BY COALESCE(
      (SELECT MAX(cm.created_at) FROM chat_messages cm WHERE cm.session_id = cs.session_id),
      cs.updated_at
    ) DESC
    LIMIT 100
  `)
  res.json({ items: sessions })
}))

router.get('/admin/chats/:sessionId', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const sessionId = chatSessionIdSchema.parse(req.params.sessionId)
  const [sessions] = await pool.execute<RowDataPacket[]>(
    `SELECT cs.session_id AS sessionId, cs.user_id AS userId,
      COALESCE(u.name, cs.contact_name) AS contactName,
      COALESCE(u.email, cs.contact_email) AS contactEmail,
      COALESCE(NULLIF(u.phone, ''), cs.contact_phone) AS contactPhone,
      cs.escalation_requested AS escalationRequested,
      cs.escalation_request AS escalationRequest, cs.created_at AS createdAt, cs.updated_at AS updatedAt
     FROM chat_sessions cs
     LEFT JOIN users u ON u.id = cs.user_id
     WHERE cs.session_id = ? LIMIT 1`,
    [sessionId],
  )
  const session = sessions[0]
  if (!session) throw new HttpError(404, 'No encontramos esa conversación.')
  const [messages] = await pool.execute<RowDataPacket[]>(
    `SELECT id, sender, message, created_at AS createdAt
     FROM chat_messages WHERE session_id = ? ORDER BY id DESC LIMIT 200`,
    [sessionId],
  )
  res.json({ session, items: messages.reverse() })
}))

router.get('/admin/notifications', requireAuth, requireAdmin, asyncRoute(async (_req, res) => {
  const [rows] = await pool.execute<(RowDataPacket & {
    pendingOrders: number
    pendingAppointments: number
    escalations: number
    criticalProducts: number
  })[]>(`
    SELECT
      (SELECT COUNT(*)
       FROM orders o
       JOIN invoices i ON i.order_id = o.id
       WHERE i.payment_status = 'pending' AND o.status NOT IN ('cancelled', 'cart')) AS pendingOrders,
      (SELECT COUNT(*) FROM service_appointments WHERE status = 'pending') AS pendingAppointments,
      (SELECT COUNT(*) FROM chat_sessions WHERE escalation_requested = 1) AS escalations,
      (SELECT COUNT(*) FROM products WHERE active = 1 AND stock <= 3) AS criticalProducts
  `)
  const row = rows[0]
  res.json({
    pendingOrders: Number(row?.pendingOrders ?? 0),
    pendingAppointments: Number(row?.pendingAppointments ?? 0),
    escalations: Number(row?.escalations ?? 0),
    criticalProducts: Number(row?.criticalProducts ?? 0),
  })
}))

const chatEscalationSchema = z.object({
  sessionId: chatSessionIdSchema,
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(190),
  phone: z.string().regex(/^\d{7,15}$/),
  request: z.string().trim().min(2).max(1000),
})

router.post('/chat/escalation', chatLimiter, optionalAuth, asyncRoute(async (req, res) => {
  const input = chatEscalationSchema.parse(req.body)
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const sessionId = await resolveChatSession(connection, input.sessionId, req.user?.id ?? null)
    const userMessage = `Solicitud de asesor: ${input.request}`
    const assistantMessage = 'Tu solicitud fue enviada al equipo de Bike Store. Un asesor se comunicará contigo usando los datos que compartiste.'
    await connection.execute(
      `UPDATE chat_sessions
       SET escalation_requested = 1, contact_name = ?, contact_email = ?, contact_phone = ?, escalation_request = ?
       WHERE session_id = ?`,
      [input.name, input.email.toLowerCase(), input.phone, input.request, sessionId],
    )
    await connection.execute(
      'INSERT INTO chat_messages (session_id, sender, message) VALUES (?, ?, ?), (?, ?, ?)',
      [sessionId, 'user', userMessage, sessionId, 'assistant', assistantMessage],
    )
    await connection.commit()
    res.status(201).json({ message: assistantMessage, createdAt: new Date().toISOString() })
  } catch (error) {
    try {
      await connection.rollback()
    } catch (rollbackError) {
      console.error('No fue posible revertir la solicitud de asesoría.', rollbackError)
    }
    throw error
  } finally {
    connection.release()
  }
}))

const appointmentSchema = z.object({
  customerName: z.string().trim().min(2).max(120),
  phone: z.string().regex(/^\d{7,15}$/, 'El teléfono debe contener entre 7 y 15 dígitos.'),
  bike: z.string().trim().min(2).max(120),
  serviceName: z.string().trim().min(2).max(120),
  serviceType: z.string().trim().max(80).nullable().optional(),
  scheduledAt: z.string().datetime({ offset: true }).refine(
    (value) => Number.isFinite(Date.parse(value)) && Date.parse(value) > Date.now(),
    'La fecha de la cita debe ser futura.',
  ),
  observations: z.string().trim().max(500).default(''),
})

router.post(['/services', '/appointments'], appointmentLimiter, optionalAuth, asyncRoute(async (req, res) => {
  const input = appointmentSchema.parse(req.body)
  const [result] = await pool.execute<ResultSetHeader>(
    'INSERT INTO service_appointments (user_id, customer_name, phone, bike, service_name, service_type, scheduled_at, observations) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [
      req.user?.id ?? null,
      input.customerName,
      input.phone,
      input.bike,
      input.serviceName,
      input.serviceType ?? null,
      new Date(input.scheduledAt).toISOString().slice(0, 19).replace('T', ' '),
      input.observations,
    ],
  )
  res.status(201).json({ id: result.insertId, status: 'pending' })
}))

router.get('/users/:userId/appointments', requireAuth, asyncRoute(async (req, res) => {
  const userId = z.coerce.number().int().positive().parse(req.params.userId)
  if (req.user!.role !== 'admin' && userId !== req.user!.id) {
    throw new HttpError(403, 'No tienes acceso a estas citas.')
  }
  const [appointments] = await pool.execute<RowDataPacket[]>(
    `SELECT id, customer_name AS customerName, phone, bike, service_name AS serviceName,
      service_type AS serviceType, DATE_FORMAT(scheduled_at, '%Y-%m-%d %H:%i') AS scheduledAt,
      status, observations, created_at AS createdAt
     FROM service_appointments
     WHERE user_id = ?
     ORDER BY scheduled_at DESC, id DESC`,
    [userId],
  )
  res.json({ items: appointments })
}))

router.get('/admin/appointments', requireAuth, requireAdmin, asyncRoute(async (_req, res) => {
  const [appointments] = await pool.execute<RowDataPacket[]>(
    `SELECT id, customer_name AS customerName, phone, bike, service_name AS serviceName,
      service_type AS serviceType, DATE_FORMAT(scheduled_at, '%Y-%m-%d %H:%i') AS scheduledAt,
      status, observations, created_at AS createdAt
     FROM service_appointments ORDER BY scheduled_at DESC, id DESC LIMIT 500`,
  )
  res.json({ items: appointments })
}))

router.patch('/admin/appointments/:id/status', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id)
  const { status } = z.object({ status: z.enum(['pending', 'in_progress', 'completed', 'cancelled']) }).parse(req.body)
  const [appointments] = await pool.execute<(RowDataPacket & { id: number })[]>(
    'SELECT id FROM service_appointments WHERE id = ? LIMIT 1',
    [id],
  )
  if (!appointments.length) throw new HttpError(404, 'No encontramos esa cita.')
  await pool.execute(
    'UPDATE service_appointments SET status = ? WHERE id = ?',
    [status, id],
  )
  res.json({ id, status })
}))

router.post('/auth/forgot-password', forgotPasswordLimiter, asyncRoute(async (req, res) => {
  const { email: submittedEmail } = passwordResetRequestSchema.parse(req.body)
  if (!isPasswordResetEmailConfigured()) {
    throw new HttpError(503, 'El servicio de correo para recuperación de contraseña no está configurado.')
  }
  const email = submittedEmail.toLowerCase()
  const connection = await pool.getConnection()
  let resetRequest: { name: string; email: string; token: string } | null = null

  try {
    await connection.beginTransaction()
    const [users] = await connection.execute<(RowDataPacket & { id: number; name: string; email: string })[]>(
      'SELECT id, name, email FROM users WHERE email = ? AND active = 1 LIMIT 1 FOR UPDATE',
      [email],
    )
    const account = users[0]
    if (account) {
      const token = randomBytes(32).toString('hex')
      const tokenHash = createHash('sha256').update(token).digest('hex')
      await connection.execute(
        'UPDATE password_reset_tokens SET used_at = CURRENT_TIMESTAMP WHERE user_id = ? AND used_at IS NULL',
        [account.id],
      )
      await connection.execute(
        'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES (?, ?, DATE_ADD(CURRENT_TIMESTAMP, INTERVAL 15 MINUTE))',
        [account.id, tokenHash],
      )
      resetRequest = { name: account.name, email: account.email, token }
    }
    await connection.commit()
  } catch (error) {
    await connection.rollback()
    throw error
  } finally {
    connection.release()
  }

  if (resetRequest) {
    const { email: recipient, name, token } = resetRequest
    void sendPasswordResetEmail(recipient, name, token).catch((error: unknown) => {
      const code = typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code?: string }).code ?? 'MAIL_DELIVERY_FAILED')
        : 'MAIL_DELIVERY_FAILED'
      console.error('No fue posible enviar el correo de restablecimiento.', { code })
    })
  }

  res.status(202).json({
    message: 'Si el correo está asociado a una cuenta activa, recibirás instrucciones para restablecer la contraseña.',
  })
}))

router.post('/auth/reset-password', resetPasswordLimiter, asyncRoute(async (req, res) => {
  const input = passwordResetSchema.parse(req.body)
  const passwordHash = await bcrypt.hash(input.password, 12)
  const tokenHash = createHash('sha256').update(input.token.toLowerCase()).digest('hex')
  const connection = await pool.getConnection()

  try {
    await connection.beginTransaction()
    const [tokenOwners] = await connection.execute<(RowDataPacket & { userId: number })[]>(
      'SELECT user_id AS userId FROM password_reset_tokens WHERE token_hash = ? LIMIT 1',
      [tokenHash],
    )
    const tokenOwner = tokenOwners[0]
    if (!tokenOwner) throw new HttpError(400, 'El enlace no es válido o ha expirado.')

    const [users] = await connection.execute<(RowDataPacket & { id: number })[]>(
      'SELECT id FROM users WHERE id = ? AND active = 1 LIMIT 1 FOR UPDATE',
      [tokenOwner.userId],
    )
    if (!users[0]) throw new HttpError(400, 'El enlace no es válido o ha expirado.')

    const [tokens] = await connection.execute<(RowDataPacket & { id: number })[]>(
      'SELECT id FROM password_reset_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > CURRENT_TIMESTAMP LIMIT 1 FOR UPDATE',
      [tokenHash],
    )
    const resetToken = tokens[0]
    if (!resetToken) throw new HttpError(400, 'El enlace no es válido o ha expirado.')

    const [consumed] = await connection.execute<ResultSetHeader>(
      'UPDATE password_reset_tokens SET used_at = CURRENT_TIMESTAMP WHERE id = ? AND used_at IS NULL AND expires_at > CURRENT_TIMESTAMP',
      [resetToken.id],
    )
    if (consumed.affectedRows !== 1) throw new HttpError(400, 'El enlace no es válido o ha expirado.')

    const [updatedUser] = await connection.execute<ResultSetHeader>(
      'UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ? AND active = 1',
      [passwordHash, tokenOwner.userId],
    )
    if (updatedUser.affectedRows !== 1) throw new HttpError(400, 'El enlace no es válido o ha expirado.')

    await connection.execute(
      'UPDATE password_reset_tokens SET used_at = CURRENT_TIMESTAMP WHERE user_id = ? AND id <> ? AND used_at IS NULL',
      [tokenOwner.userId, resetToken.id],
    )
    await connection.commit()
  } catch (error) {
    await connection.rollback()
    throw error
  } finally {
    connection.release()
  }

  res.clearCookie('bs-bike-store-session', sessionCookieOptions)
  res.json({ message: 'La contraseña se actualizó. Inicia sesión con tu nueva contraseña.' })
}))

router.post('/auth/register', loginLimiter, asyncRoute(async (req, res) => {
  const parsed = registerSchema.safeParse(req.body)
  if (!parsed.success) {
    const errors: Record<string, string> = {}
    for (const issue of parsed.error.issues) {
      const field = String(issue.path[0] ?? 'form')
      if (!errors[field]) errors[field] = issue.message
    }
    res.status(400).json({ errors })
    return
  }
  const input = parsed.data
  const email = input.email.toLowerCase()
  const [existingUsers] = await pool.execute<RowDataPacket[]>(
    'SELECT id FROM users WHERE email = ? LIMIT 1',
    [email],
  )
  if (existingUsers.length) {
    res.status(400).json({ errors: { email: 'El correo ya está registrado o no tiene formato válido.' } })
    return
  }
  const passwordHash = await bcrypt.hash(input.password, 12)
  let result: ResultSetHeader
  try {
    ;[result] = await pool.execute<ResultSetHeader>(
      'INSERT INTO users (name, email, password_hash, phone, terms_accepted_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)',
      [input.name, email, passwordHash, input.phone],
    )
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error
      && String((error as { code?: string }).code ?? '') === 'ER_DUP_ENTRY') {
      res.status(400).json({ errors: { email: 'El correo ya está registrado o no tiene formato válido.' } })
      return
    }
    throw error
  }
  const user: AuthUser = { id: result.insertId, name: input.name, email, role: 'client' }
  res.cookie('bs-bike-store-session', createToken(user), sessionCookieOptions)
  res.status(201).json({ user })
}))

router.post('/auth/login', loginLimiter, asyncRoute(async (req, res) => {
  const input = z.object({ email: z.string().email(), password: z.string().min(1).max(72) }).parse(req.body)
  const [rows] = await pool.execute<(RowDataPacket & { id: number; name: string; email: string; role: AuthUser['role']; password_hash: string; active: boolean; token_version: number })[]>(
    'SELECT id, name, email, role, password_hash, active, token_version FROM users WHERE email = ? LIMIT 1',
    [input.email.toLowerCase()],
  )
  const account = rows[0]
  if (!account || !(await bcrypt.compare(input.password, account.password_hash))) {
    throw new HttpError(401, 'Correo o contraseña incorrectos.')
  }
  if (!account.active) throw new HttpError(403, 'Esta cuenta está deshabilitada.')
  const user: AuthUser = { id: account.id, name: account.name, email: account.email, role: account.role }
  res.cookie('bs-bike-store-session', createToken(user, account.token_version), sessionCookieOptions)
  res.json({ user })
}))

router.get('/auth/me', requireAuth, (req, res) => res.json({ user: req.user }))
router.post('/auth/logout', (_req, res) => {
  res.clearCookie('bs-bike-store-session', sessionCookieOptions)
  res.status(204).end()
})

router.get('/cart/:userId', requireAuth, asyncRoute(async (req, res) => {
  const userId = z.coerce.number().int().positive().parse(req.params.userId)
  if (req.user!.role !== 'client' || userId !== req.user!.id) throw new HttpError(403, 'No tienes acceso a este carrito.')
  const [items] = await pool.execute<RowDataPacket[]>(
    `SELECT p.id, p.name, p.category, p.price, p.image_url AS img, oi.quantity AS qty
     FROM orders o
     JOIN order_items oi ON oi.order_id = o.id
     JOIN products p ON p.id = oi.product_id
     WHERE o.user_id = ? AND o.status = 'cart' ORDER BY oi.id`,
    [req.user!.id],
  )
  res.json({ items })
}))

router.post('/cart', requireAuth, asyncRoute(async (req, res) => {
  if (req.user!.role !== 'client') throw new HttpError(403, 'Solo los clientes pueden guardar un carrito.')
  const { items } = cartSyncSchema.parse(req.body)
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const [users] = await connection.execute<RowDataPacket[]>(
      'SELECT id FROM users WHERE id = ? FOR UPDATE',
      [req.user!.id],
    )
    if (!users.length) throw new HttpError(401, 'La cuenta ya no está disponible.')
    const productIds = items.map((item) => item.productId).sort((a, b) => a - b)
    if (productIds.length) {
      const [products] = await connection.execute<(RowDataPacket & { id: number; stock: number })[]>(
        `SELECT id, stock FROM products
         WHERE active = 1 AND id IN (${productIds.map(() => '?').join(', ')})
         ORDER BY id FOR UPDATE`,
        productIds,
      )
      if (products.length !== items.length) throw new HttpError(400, 'Uno o más productos ya no están disponibles.')
      const stockById = new Map(products.map((product) => [product.id, product.stock]))
      for (const item of items) {
        if (item.quantity > Number(stockById.get(item.productId))) {
          throw new HttpError(409, `Inventario insuficiente para el producto ${item.productId}.`)
        }
      }
    }
    const [carts] = await connection.execute<(RowDataPacket & { id: number })[]>(
      "SELECT id FROM orders WHERE user_id = ? AND status = 'cart' FOR UPDATE",
      [req.user!.id],
    )
    let cartOrderId = carts[0]?.id
    if (!items.length) {
      if (cartOrderId) await connection.execute('DELETE FROM orders WHERE id = ?', [cartOrderId])
      await connection.commit()
      res.json({ ok: true })
      return
    }
    if (cartOrderId) {
      await connection.execute(
        `DELETE FROM order_items WHERE order_id = ? AND product_id NOT IN (${items.map(() => '?').join(', ')})`,
        [cartOrderId, ...items.map((item) => item.productId)],
      )
      await connection.execute('UPDATE orders SET updated_at = CURRENT_TIMESTAMP WHERE id = ?', [cartOrderId])
    } else {
      const [result] = await connection.execute<ResultSetHeader>(
        `INSERT INTO orders (
          user_id, status, total, shipping_name, shipping_phone, shipping_department,
          shipping_city, shipping_address, shipping_notes
        ) VALUES (?, 'cart', 0, '', '', '', '', '', NULL)`,
        [req.user!.id],
      )
      cartOrderId = result.insertId
    }
    for (const item of items) {
      const [result] = await connection.execute<ResultSetHeader>(
        `INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity)
         SELECT ?, id, name, price, ? FROM products WHERE id = ? AND active = 1
         ON DUPLICATE KEY UPDATE
           product_name = VALUES(product_name),
           unit_price = VALUES(unit_price),
           quantity = VALUES(quantity)`,
        [cartOrderId, item.quantity, item.productId],
      )
      if (!result.affectedRows) throw new HttpError(400, `No encontramos el producto ${item.productId}.`)
    }
    await connection.commit()
    res.json({ ok: true })
  } catch (error) {
    await connection.rollback()
    throw error
  } finally {
    connection.release()
  }
}))

router.delete('/cart/:userId/:productId', requireAuth, asyncRoute(async (req, res) => {
  const userId = z.coerce.number().int().positive().parse(req.params.userId)
  const productId = z.coerce.number().int().positive().parse(req.params.productId)
  if (req.user!.role !== 'client' || userId !== req.user!.id) throw new HttpError(403, 'No tienes acceso a este carrito.')
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    await connection.execute('SELECT id FROM users WHERE id = ? FOR UPDATE', [userId])
    const [carts] = await connection.execute<(RowDataPacket & { id: number })[]>(
      "SELECT id FROM orders WHERE user_id = ? AND status = 'cart' FOR UPDATE",
      [userId],
    )
    if (carts[0]) {
      await connection.execute(
        'DELETE FROM order_items WHERE order_id = ? AND product_id = ?',
        [carts[0].id, productId],
      )
      const [remaining] = await connection.execute<RowDataPacket[]>(
        'SELECT id FROM order_items WHERE order_id = ? LIMIT 1',
        [carts[0].id],
      )
      if (!remaining.length) await connection.execute('DELETE FROM orders WHERE id = ?', [carts[0].id])
      else await connection.execute('UPDATE orders SET updated_at = CURRENT_TIMESTAMP WHERE id = ?', [carts[0].id])
    }
    await connection.commit()
    res.status(204).end()
  } catch (error) {
    await connection.rollback()
    throw error
  } finally {
    connection.release()
  }
}))

router.get('/wishlist/:userId', requireAuth, asyncRoute(async (req, res) => {
  const userId = z.coerce.number().int().positive().parse(req.params.userId)
  const sessionUser = req.user
  if (!sessionUser || userId !== sessionUser.id) throw new HttpError(403, 'No tienes acceso a esta lista de deseos.')
  const [items] = await pool.execute<RowDataPacket[]>(
    `SELECT p.id, p.name, p.category, p.price AS originalPrice,
      COALESCE(ROUND(p.price * (100 - COALESCE(active_offer.discount, 0)) / 100), p.price) AS price,
      active_offer.id AS offerId, active_offer.title AS offerTitle,
      active_offer.discount AS offerDiscount, p.stock, p.description, p.image_url AS img,
      p.gallery, p.specs, p.badge, p.sold_count AS soldCount,
      p.created_at AS createdAt
     FROM users u
     JOIN JSON_TABLE(u.wishlist_product_ids, '$[*]' COLUMNS (
       wishlist_position FOR ORDINALITY,
       product_id BIGINT UNSIGNED PATH '$'
     )) wishlist_item ON TRUE
     JOIN products p ON p.id = wishlist_item.product_id
     ${activeOfferJoin}
     WHERE u.id = ? AND p.active = 1
     ORDER BY wishlist_item.wishlist_position DESC`,
    [userId],
  )
  res.json({ items })
}))

router.post('/wishlist', requireAuth, asyncRoute(async (req, res) => {
  const { productId, action } = wishlistSchema.parse(req.body)
  const userId = req.user?.id
  if (!userId) throw new HttpError(401, 'Debes iniciar sesión para continuar.')
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const [users] = await connection.execute<(RowDataPacket & { wishlistProductIds: unknown })[]>(
      'SELECT wishlist_product_ids AS wishlistProductIds FROM users WHERE id = ? FOR UPDATE',
      [userId],
    )
    const account = users[0]
    if (!account) throw new HttpError(401, 'La cuenta ya no está disponible.')
    const [products] = await connection.execute<RowDataPacket[]>(
      'SELECT id FROM products WHERE id = ? AND active = 1 FOR SHARE',
      [productId],
    )
    if (!products.length) throw new HttpError(404, 'No encontramos ese producto disponible.')

    const productIds = parseWishlistProductIds(account.wishlistProductIds)
    let saved = true
    if (action === 'add') {
      if (!productIds.includes(productId)) productIds.push(productId)
    } else {
      saved = !productIds.includes(productId)
      if (saved) productIds.push(productId)
      else productIds.splice(productIds.indexOf(productId), 1)
    }
    await connection.execute(
      'UPDATE users SET wishlist_product_ids = CAST(? AS JSON) WHERE id = ?',
      [JSON.stringify(productIds), userId],
    )

    await connection.commit()
    res.json({ productId, saved })
  } catch (error) {
    try {
      await connection.rollback()
    } catch (rollbackError) {
      console.error('No fue posible revertir la operación de lista de deseos.', rollbackError)
    }
    throw error
  } finally {
    connection.release()
  }
}))

router.delete('/wishlist/:userId/:productId', requireAuth, asyncRoute(async (req, res) => {
  const userId = z.coerce.number().int().positive().parse(req.params.userId)
  const productId = z.coerce.number().int().positive().parse(req.params.productId)
  const sessionUser = req.user
  if (!sessionUser || userId !== sessionUser.id) throw new HttpError(403, 'No tienes acceso a esta lista de deseos.')

  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const [users] = await connection.execute<(RowDataPacket & { wishlistProductIds: unknown })[]>(
      'SELECT wishlist_product_ids AS wishlistProductIds FROM users WHERE id = ? FOR UPDATE',
      [userId],
    )
    if (!users[0]) throw new HttpError(401, 'La cuenta ya no está disponible.')
    const wishlist = parseWishlistProductIds(users[0].wishlistProductIds)
    await connection.execute(
      'UPDATE users SET wishlist_product_ids = CAST(? AS JSON) WHERE id = ?',
      [JSON.stringify(wishlist.filter((id) => id !== productId)), userId],
    )
    await connection.commit()
    res.status(204).end()
  } catch (error) {
    try {
      await connection.rollback()
    } catch (rollbackError) {
      console.error('No fue posible revertir la eliminación de lista de deseos.', rollbackError)
    }
    throw error
  } finally {
    connection.release()
  }
}))

router.get('/admin/users', requireAuth, requireAdmin, asyncRoute(async (_req, res) => {
  const [users] = await pool.execute<RowDataPacket[]>(
    "SELECT id, name, email, role, DATE_FORMAT(created_at, '%Y-%m-%d') AS createdAt, active FROM users WHERE role = 'admin' ORDER BY created_at DESC LIMIT 200",
  )
  res.json({ items: users })
}))

router.post('/admin/users', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const input = z.object({
    name: z.string().trim().min(2).max(120),
    email: z.string().trim().email().max(190),
    password: z.string().min(12).max(72),
  }).parse(req.body)
  const passwordHash = await bcrypt.hash(input.password, 12)
  const [result] = await pool.execute<ResultSetHeader>(
    "INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, 'admin')",
    [input.name, input.email.toLowerCase(), passwordHash],
  )
  res.status(201).json({
    id: result.insertId,
    name: input.name,
    email: input.email.toLowerCase(),
    role: 'admin',
    createdAt: new Date().toISOString().slice(0, 10),
    active: true,
  })
}))

router.patch('/admin/users/:id/active', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id)
  const { active } = z.object({ active: z.boolean() }).parse(req.body)
  if (!active && id === req.user!.id) throw new HttpError(409, 'No puedes deshabilitar tu propia cuenta.')
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    if (!active) {
      const [admins] = await connection.execute<(RowDataPacket & { id: number })[]>(
        "SELECT id FROM users WHERE role = 'admin' AND active = 1 FOR UPDATE",
      )
      if (admins.length <= 1) throw new HttpError(409, 'Debe permanecer al menos un administrador habilitado.')
    }
    const [result] = await connection.execute<ResultSetHeader>(
      "UPDATE users SET active = ? WHERE id = ? AND role = 'admin'",
      [active, id],
    )
    if (!result.affectedRows) throw new HttpError(404, 'No encontramos ese usuario.')
    await connection.commit()
    res.json({ id, active })
  } catch (error) {
    await connection.rollback()
    throw error
  } finally {
    connection.release()
  }
}))

router.get('/admin/clients', requireAuth, requireAdmin, asyncRoute(async (_req, res) => {
  const [clients] = await pool.execute<RowDataPacket[]>(
    `SELECT u.id, u.name, u.email, COALESCE(u.phone, '') AS phone, u.active,
      COUNT(o.id) AS orders, COALESCE(SUM(o.total), 0) AS totalSpent,
      MAX(o.created_at) AS lastOrder
     FROM users u LEFT JOIN orders o ON o.user_id = u.id AND o.status <> 'cart'
     WHERE u.role = 'client'
     GROUP BY u.id, u.name, u.email, u.phone, u.active
     ORDER BY u.created_at DESC LIMIT 500`,
  )
  res.json({ items: clients })
}))

router.get('/admin/customers/:userId/orders', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const userId = z.coerce.number().int().positive().parse(req.params.userId)
  const [customers] = await pool.execute<RowDataPacket[]>(
    "SELECT id FROM users WHERE id = ? AND role = 'client' LIMIT 1",
    [userId],
  )
  if (!customers.length) throw new HttpError(404, 'No encontramos ese cliente.')
  const [orders] = await pool.execute<RowDataPacket[]>(
    `SELECT u.id AS userId, o.id, o.status, o.total, o.created_at AS createdAt,
      JSON_ARRAYAGG(JSON_OBJECT(
        'productId', oi.product_id,
        'name', oi.product_name,
        'quantity', oi.quantity,
        'unitPrice', oi.unit_price
      )) AS items
     FROM users u
     JOIN orders o ON o.user_id = u.id
     JOIN order_items oi ON oi.order_id = o.id
     WHERE u.id = ? AND o.status <> 'cart'
     GROUP BY u.id, o.id, o.status, o.total, o.created_at
     ORDER BY o.created_at DESC`,
    [userId],
  )
  res.json({
    items: orders.map((order) => ({
      ...order,
      userId: Number(order.userId),
      id: Number(order.id),
      total: Number(order.total),
      status: toOrderStatus(String(order.status)),
      createdAt: new Date(order.createdAt as string | Date).toISOString(),
      items: typeof order.items === 'string' ? JSON.parse(order.items) : order.items,
    })),
  })
}))

router.get('/admin/dashboard', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const { limit } = z.object({
    limit: z.coerce.number().int().min(1).max(10).default(5),
  }).parse(req.query)

  try {
    const [metricRows] = await pool.execute<(RowDataPacket & {
      totalRevenue: number | null;
      pendingOrders: number | null;
      criticalProducts: number | null;
      totalClients: number | null;
    })[]>(`
      SELECT
        COALESCE((SELECT SUM(total) FROM orders WHERE status NOT IN ('cancelled', 'cart')), 0) AS totalRevenue,
        COALESCE((
          SELECT COUNT(*)
          FROM orders o
          JOIN invoices i ON i.order_id = o.id
          WHERE i.payment_status = 'pending' AND o.status NOT IN ('cancelled', 'cart')
        ), 0) AS pendingOrders,
        COALESCE((SELECT COUNT(*) FROM products WHERE active = 1 AND stock <= 5), 0) AS criticalProducts,
        COALESCE((SELECT COUNT(*) FROM users WHERE role = 'client' AND active = 1), 0) AS totalClients
    `)

    const [recentRows] = await pool.execute<RowDataPacket[]>(`
      SELECT
        u.id,
        u.name,
        u.email,
        MAX(o.created_at) AS lastOrderAt,
        COUNT(o.id) AS orders
      FROM users u
      LEFT JOIN orders o ON o.user_id = u.id AND o.status <> 'cart'
      WHERE u.role = 'client' AND u.active = 1
      GROUP BY u.id, u.name, u.email
      ORDER BY MAX(o.created_at) DESC, u.created_at DESC
      LIMIT ?
    `, [limit])

    const metrics = metricRows[0] ?? {
      totalRevenue: 0,
      pendingOrders: 0,
      criticalProducts: 0,
      totalClients: 0,
    }

    res.json({
      metrics: {
        totalRevenue: Number(metrics.totalRevenue ?? 0),
        pendingOrders: Number(metrics.pendingOrders ?? 0),
        criticalProducts: Number(metrics.criticalProducts ?? 0),
        totalClients: Number(metrics.totalClients ?? 0),
      },
      recentClients: recentRows.map((row) => ({
        id: Number(row.id),
        name: String(row.name ?? ''),
        email: String(row.email ?? ''),
        lastOrderAt: row.lastOrderAt ? new Date(String(row.lastOrderAt)).toISOString() : null,
        orders: Number(row.orders ?? 0),
      })),
    })
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error) {
      const code = String((error as { code?: string }).code ?? '')
      if (['ECONNRESET', 'PROTOCOL_CONNECTION_LOST', 'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR', 'ETIMEDOUT'].includes(code)) {
        throw new HttpError(503, 'La base de datos no está disponible en este momento.')
      }
    }
    throw error
  }
}))

router.post('/admin/clients', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const client = z.object({
    name: z.string().trim().min(2).max(120),
    email: z.string().trim().email().max(190),
    password: z.string().min(10).max(72),
    phone: z.string().trim().min(7).max(30),
    termsAccepted: z.literal(true, { error: 'Debes registrar la aceptación de términos y privacidad.' }),
  }).parse(req.body)
  const passwordHash = await bcrypt.hash(client.password, 12)
  const [result] = await pool.execute<ResultSetHeader>(
    'INSERT INTO users (name, email, password_hash, phone, terms_accepted_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)',
    [client.name, client.email.toLowerCase(), passwordHash, client.phone],
  )
  res.status(201).json({
    id: result.insertId,
    name: client.name,
    email: client.email.toLowerCase(),
    phone: client.phone,
    active: true,
    orders: 0,
    totalSpent: 0,
    lastOrder: null,
  })
}))

router.patch('/admin/clients/:id/active', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id)
  const { active } = z.object({ active: z.boolean() }).parse(req.body)
  const [result] = await pool.execute<ResultSetHeader>(
    "UPDATE users SET active = ? WHERE id = ? AND role = 'client'",
    [active, id],
  )
  if (!result.affectedRows) throw new HttpError(404, 'No encontramos ese cliente.')
  res.json({ id, active })
}))

router.get('/admin/offers', requireAuth, requireAdmin, asyncRoute(async (_req, res) => {
  const [offers] = await pool.execute<RowDataPacket[]>(
    `SELECT id, title, discount, code,
      DATE_FORMAT(valid_from, '%Y-%m-%d') AS validFrom,
      DATE_FORMAT(valid_until, '%Y-%m-%d') AS validUntil, active,
      COALESCE((SELECT JSON_ARRAYAGG(p.id) FROM products p WHERE p.offer_id = offers.id), JSON_ARRAY()) AS productIds
     FROM offers ORDER BY id DESC LIMIT 200`,
  )
  res.json({ items: offers })
}))

const offerSchema = z.object({
  title: z.string().trim().min(2).max(120),
  discount: z.number().int().min(1).max(100),
  code: z.string().trim().min(2).max(40).transform((code) => code.toUpperCase()),
  validFrom: z.iso.date(),
  validUntil: z.union([z.iso.date(), z.literal('')]).optional(),
  productIds: z.array(z.number().int().positive()).min(1).max(500)
    .refine((ids) => new Set(ids).size === ids.length, 'No repitas productos en una oferta.'),
}).superRefine((offer, context) => {
  if (offer.validUntil && offer.validUntil < offer.validFrom) {
    context.addIssue({ code: 'custom', path: ['validUntil'], message: 'La fecha final debe ser igual o posterior a la inicial.' })
  }
})

async function validateOfferProducts(
  productIds: number[],
  connection: Awaited<ReturnType<typeof pool.getConnection>>,
  currentOfferId?: number,
): Promise<void> {
  const placeholders = productIds.map(() => '?').join(', ')
  const [products] = await connection.execute<(RowDataPacket & { id: number })[]>(
    `SELECT id FROM products WHERE id IN (${placeholders}) ORDER BY id FOR UPDATE`,
    productIds,
  )
  if (products.length !== productIds.length) throw new HttpError(400, 'Uno o más productos de la oferta no existen.')
  const offerCondition = currentOfferId === undefined ? '' : 'AND p.offer_id <> ?'
  const [conflicts] = await connection.execute<(RowDataPacket & { id: number })[]>(
    `SELECT p.id FROM products p
     JOIN offers o ON o.id = p.offer_id
     WHERE p.id IN (${placeholders}) ${offerCondition}
       AND o.active = 1 AND o.valid_from <= CURRENT_DATE()
       AND (o.valid_until IS NULL OR o.valid_until >= CURRENT_DATE())
     LIMIT 1`,
    currentOfferId === undefined ? productIds : [...productIds, currentOfferId],
  )
  if (conflicts.length) {
    throw new HttpError(409, 'Este producto ya tiene una oferta activa. Desactívala o elimínala antes de asignar o activar una nueva.')
  }
}

router.post('/admin/offers', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const offer = offerSchema.parse(req.body)
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    await validateOfferProducts(offer.productIds, connection)
    const [result] = await connection.execute<ResultSetHeader>(
      'INSERT INTO offers (title, discount, code, valid_from, valid_until) VALUES (?, ?, ?, ?, ?)',
      [offer.title, offer.discount, offer.code, offer.validFrom, offer.validUntil || null],
    )
    await connection.execute(
      `UPDATE products SET offer_id = ? WHERE id IN (${offer.productIds.map(() => '?').join(', ')})`,
      [result.insertId, ...offer.productIds],
    )
    await connection.commit()
    res.status(201).json({ id: result.insertId, ...offer, validUntil: offer.validUntil || '', active: true })
  } catch (error) {
    await connection.rollback()
    throw error
  } finally {
    connection.release()
  }
}))

router.patch('/admin/offers/:id', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id)
  const offer = offerSchema.parse(req.body)
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const [existingOffers] = await connection.execute<(RowDataPacket & { active: number })[]>(
      'SELECT active FROM offers WHERE id = ? FOR UPDATE',
      [id],
    )
    const existingOffer = existingOffers[0]
    if (!existingOffer) throw new HttpError(404, 'No encontramos esa oferta.')
    await validateOfferProducts(offer.productIds, connection, id)
    await connection.execute<ResultSetHeader>(
      'UPDATE offers SET title = ?, discount = ?, code = ?, valid_from = ?, valid_until = ? WHERE id = ?',
      [offer.title, offer.discount, offer.code, offer.validFrom, offer.validUntil || null, id],
    )
    await connection.execute(
      `UPDATE products SET offer_id = NULL WHERE offer_id = ? AND id NOT IN (${offer.productIds.map(() => '?').join(', ')})`,
      [id, ...offer.productIds],
    )
    await connection.execute(
      `UPDATE products SET offer_id = ? WHERE id IN (${offer.productIds.map(() => '?').join(', ')})`,
      [id, ...offer.productIds],
    )
    await connection.commit()
    res.json({ id, ...offer, validUntil: offer.validUntil || '', active: Boolean(existingOffer.active) })
  } catch (error) {
    await connection.rollback()
    throw error
  } finally {
    connection.release()
  }
}))

router.patch('/admin/offers/:id/active', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id)
  const { active } = z.object({ active: z.boolean() }).parse(req.body)
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const [offers] = await connection.execute<RowDataPacket[]>(
      'SELECT id FROM offers WHERE id = ? FOR UPDATE',
      [id],
    )
    if (!offers.length) throw new HttpError(404, 'No encontramos esa oferta.')
    if (!active) {
      await connection.execute('SELECT id FROM products WHERE offer_id = ? ORDER BY id FOR UPDATE', [id])
      await connection.execute('UPDATE products SET offer_id = NULL WHERE offer_id = ?', [id])
    }
    await connection.execute('UPDATE offers SET active = ? WHERE id = ?', [active, id])
    await connection.commit()
    res.json({ id, active })
  } catch (error) {
    await connection.rollback()
    throw error
  } finally {
    connection.release()
  }
}))

router.delete('/admin/offers/:id', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id)
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const [offers] = await connection.execute<RowDataPacket[]>(
      'SELECT id FROM offers WHERE id = ? FOR UPDATE',
      [id],
    )
    if (!offers.length) throw new HttpError(404, 'No encontramos esa oferta.')
    await connection.execute('SELECT id FROM products WHERE offer_id = ? ORDER BY id FOR UPDATE', [id])
    await connection.execute('UPDATE products SET offer_id = NULL WHERE offer_id = ?', [id])
    await connection.execute('UPDATE offers SET active = 0 WHERE id = ?', [id])
    await connection.commit()
    res.status(204).end()
  } catch (error) {
    await connection.rollback()
    throw error
  } finally {
    connection.release()
  }
}))

router.get('/products', asyncRoute(async (req, res) => {
  const querySchema = z.object({
    category: z.string().trim().max(80).optional(),
    search: z.string().trim().max(120).optional(),
    minPrice: z.coerce.number().int().min(0).optional(),
    maxPrice: z.coerce.number().int().min(0).optional(),
    sort: z.enum(['relevance', 'price_asc', 'price_desc', 'newest', 'popular']).default('relevance'),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(24),
  }).parse(req.query)
  const conditions = ['p.active = 1']
  const values: (string | number)[] = []
  if (querySchema.category && querySchema.category !== 'Todas') {
    conditions.push('p.category = ?')
    values.push(querySchema.category)
  }
  if (querySchema.search) {
    conditions.push('(p.name LIKE ? OR p.description LIKE ?)')
    values.push(`%${querySchema.search}%`, `%${querySchema.search}%`)
  }
  const effectivePrice = 'COALESCE(ROUND(p.price * (100 - COALESCE(active_offer.discount, 0)) / 100), p.price)'
  if (querySchema.minPrice !== undefined) { conditions.push(`${effectivePrice} >= ?`); values.push(querySchema.minPrice) }
  if (querySchema.maxPrice !== undefined) { conditions.push(`${effectivePrice} <= ?`); values.push(querySchema.maxPrice) }
  const orderBy = {
    relevance: 'p.created_at DESC',
    price_asc: `${effectivePrice} ASC`,
    price_desc: `${effectivePrice} DESC`,
    newest: 'p.created_at DESC',
    popular: 'p.sold_count DESC, p.created_at DESC',
  }[querySchema.sort]
  const where = conditions.join(' AND ')
  const offset = (querySchema.page - 1) * querySchema.limit
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT p.id, p.name, p.category, p.price AS originalPrice,
      ${effectivePrice} AS price, active_offer.id AS offerId,
      active_offer.title AS offerTitle, active_offer.discount AS offerDiscount,
      p.stock, p.description, p.image_url AS img, p.gallery, p.specs, p.badge,
      p.sold_count AS soldCount,
      p.created_at AS createdAt
     FROM products p ${activeOfferJoin}
     WHERE ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
    [...values, querySchema.limit, offset],
  )
  const [countRows] = await pool.execute<(RowDataPacket & { total: number })[]>(
    `SELECT COUNT(*) AS total FROM products p ${activeOfferJoin} WHERE ${where}`,
    values,
  )
  res.json({ items: rows, page: querySchema.page, limit: querySchema.limit, total: countRows[0].total })
}))

router.get('/products/:id', asyncRoute(async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id)
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT p.id, p.name, p.category, p.price AS originalPrice,
      COALESCE(ROUND(p.price * (100 - COALESCE(active_offer.discount, 0)) / 100), p.price) AS price,
      active_offer.id AS offerId, active_offer.title AS offerTitle,
      active_offer.discount AS offerDiscount, p.stock, p.description, p.image_url AS img,
      p.gallery, p.specs, p.badge, p.sold_count AS soldCount,
      p.created_at AS createdAt
     FROM products p ${activeOfferJoin} WHERE p.id = ? AND p.active = 1 LIMIT 1`,
    [id],
  )
  if (!rows[0]) throw new HttpError(404, 'No encontramos ese producto.')
  res.json(rows[0])
}))

router.post('/products', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const product = productSchema.parse(req.body)
  const [result] = await pool.execute<ResultSetHeader>(
    'INSERT INTO products (name, category, price, stock, description, image_url, gallery, specs, badge, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [product.name, product.category, product.price, product.stock, product.description, product.imageUrl ?? null, JSON.stringify(product.gallery), JSON.stringify(product.specs), product.badge ?? null, product.active],
  )
  res.status(201).json({ id: result.insertId, ...product })
}))

router.patch('/products/:id', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id)
  const patch = productSchema.partial().parse(req.body)
  const columns: Record<string, string> = {
    name: 'name', category: 'category', price: 'price', stock: 'stock', description: 'description',
    imageUrl: 'image_url', gallery: 'gallery', specs: 'specs', badge: 'badge', active: 'active',
  }
  const entries = Object.entries(patch)
  if (!entries.length) throw new HttpError(400, 'Debes enviar al menos un campo para actualizar.')
  const assignments = entries.map(([key]) => `\`${columns[key]}\` = ?`).join(', ')
  const [result] = await pool.execute<ResultSetHeader>(
    `UPDATE products SET ${assignments} WHERE id = ?`,
    [...entries.map(([key, value]) => key === 'gallery' || key === 'specs' ? JSON.stringify(value) : value), id],
  )
  if (!result.affectedRows) throw new HttpError(404, 'No encontramos ese producto.')
  res.json({ id, ...patch })
}))

router.delete('/products/:id', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id)
  const [result] = await pool.execute<ResultSetHeader>('UPDATE products SET active = 0 WHERE id = ?', [id])
  if (!result.affectedRows) throw new HttpError(404, 'No encontramos ese producto.')
  res.status(204).end()
}))

router.get('/admin/products', requireAuth, requireAdmin, asyncRoute(async (_req, res) => {
  const [products] = await pool.execute<RowDataPacket[]>(
    `SELECT p.id, p.name, p.category, p.price, p.stock, p.description, p.image_url AS img,
      p.gallery, p.specs, p.badge, p.active, p.sold_count AS soldCount,
      p.offer_id AS offerId, o.title AS offerTitle,
      (o.active = 1 AND o.valid_from <= CURRENT_DATE()
        AND (o.valid_until IS NULL OR o.valid_until >= CURRENT_DATE())) AS offerIsCurrent
     FROM products p LEFT JOIN offers o ON o.id = p.offer_id
     ORDER BY p.created_at DESC LIMIT 100`,
  )
  res.json({ items: products })
}))

router.post('/orders', requireAuth, asyncRoute(async (req, res) => {
  const input = orderSchema.parse(req.body)
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const [users] = await connection.execute<(RowDataPacket & { name: string; email: string })[]>(
      'SELECT name, email FROM users WHERE id = ? FOR UPDATE',
      [req.user!.id],
    )
    const account = users[0]
    if (!account) throw new HttpError(401, 'La cuenta ya no está disponible.')
    const [carts] = await connection.execute<(RowDataPacket & { id: number })[]>(
      "SELECT id FROM orders WHERE user_id = ? AND status = 'cart' FOR UPDATE",
      [req.user!.id],
    )
    const cartOrderId = carts[0]?.id
    const quantities = new Map<number, number>()
    for (const item of input.items) {
      quantities.set(item.productId, (quantities.get(item.productId) ?? 0) + item.quantity)
    }
    const normalizedItems = [...quantities].map(([productId, quantity]) => ({ productId, quantity })).sort((a, b) => a.productId - b.productId)
    if (normalizedItems.some((item) => item.quantity > 20)) throw new HttpError(400, 'La cantidad máxima por producto es 20.')
    let orderId = cartOrderId
    if (!orderId) {
      const [orderResult] = await connection.execute<ResultSetHeader>(
        `INSERT INTO orders (
          user_id, status, total, shipping_name, shipping_phone, shipping_department,
          shipping_city, shipping_address, shipping_notes
        ) VALUES (?, 'cart', 0, '', '', '', '', '', NULL)`,
        [req.user!.id],
      )
      orderId = orderResult.insertId
    }
    const productIds = normalizedItems.map((item) => item.productId)
    const [products] = await connection.execute<(RowDataPacket & {
      id: number
      name: string
      price: number | string
      stock: number
      discount: number | null
    })[]>(
      `SELECT p.id, p.name, p.price, p.stock, active_offer.discount
       FROM products p
       LEFT JOIN offers active_offer ON active_offer.id = p.offer_id
         AND active_offer.active = 1 AND active_offer.valid_from <= CURRENT_DATE()
         AND (active_offer.valid_until IS NULL OR active_offer.valid_until >= CURRENT_DATE())
       WHERE p.active = 1 AND p.id IN (${productIds.map(() => '?').join(', ')})
       ORDER BY p.id FOR UPDATE`,
      productIds,
    )
    if (products.length !== normalizedItems.length) {
      throw new HttpError(400, 'Uno o más productos ya no están disponibles.')
    }
    const productsById = new Map(products.map((product) => [product.id, product]))
    for (const item of normalizedItems) {
      const product = productsById.get(item.productId)
      if (!product) throw new HttpError(400, `El producto ${item.productId} ya no está disponible.`)
      if (Number(product.stock) < item.quantity) throw new HttpError(409, `Inventario insuficiente para ${product.name}.`)
    }
    const itemIds = normalizedItems.map((item) => item.productId)
    await connection.execute(
      `DELETE FROM order_items WHERE order_id = ? AND product_id NOT IN (${itemIds.map(() => '?').join(', ')})`,
      [orderId, ...itemIds],
    )
    for (const item of normalizedItems) {
      const product = productsById.get(item.productId)
      if (!product) throw new HttpError(400, `El producto ${item.productId} ya no está disponible.`)
      const unitPrice = calculateDiscountedUnitPrice(product.price, Number(product.discount ?? 0))
      await connection.execute(
        `INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           product_name = VALUES(product_name),
           unit_price = VALUES(unit_price),
           quantity = VALUES(quantity)`,
        [orderId, item.productId, product.name, unitPrice, item.quantity],
      )
    }
    const [cartItems] = await connection.execute<(RowDataPacket & {
      productId: number
      name: string
      unitPrice: number | string
      quantity: number
    })[]>(
      `SELECT oi.product_id AS productId, oi.product_name AS name, oi.unit_price AS unitPrice, oi.quantity
       FROM order_items oi
       WHERE oi.order_id = ? ORDER BY oi.product_id FOR UPDATE`,
      [orderId],
    )
    if (cartItems.length !== normalizedItems.length) {
      throw new HttpError(409, 'No fue posible validar todas las líneas del pedido.')
    }
    const subtotalBigInt = cartItems.reduce(
      (total, item) => total + BigInt(item.unitPrice) * BigInt(item.quantity),
      0n,
    )
    const taxRate = 19
    const taxAmountBigInt = calculateTax(subtotalBigInt, taxRate)
    const totalBigInt = subtotalBigInt + taxAmountBigInt
    const subtotal = toSafeAmount(subtotalBigInt)
    const taxAmount = toSafeAmount(taxAmountBigInt)
    const total = toSafeAmount(totalBigInt)
    for (const item of normalizedItems) {
      const [result] = await connection.execute<ResultSetHeader>(
        `UPDATE products SET stock = stock - ?, sold_count = sold_count + ?
         WHERE id = ? AND stock >= ?`,
        [item.quantity, item.quantity, item.productId, item.quantity],
      )
      if (result.affectedRows !== 1) throw new HttpError(409, 'El inventario cambió durante el checkout. Inténtalo nuevamente.')
    }
    const [orderUpdate] = await connection.execute<ResultSetHeader>(
      `UPDATE orders SET status = 'paid', total = ?, shipping_name = ?, shipping_phone = ?,
        shipping_department = ?, shipping_city = ?, shipping_address = ?, shipping_notes = ?
       WHERE id = ? AND status = 'cart'`,
      [
        total, input.shipping.name, input.shipping.phone, input.shipping.department,
        input.shipping.city, input.shipping.address, input.shipping.notes ?? null, orderId,
      ],
    )
    if (orderUpdate.affectedRows !== 1) throw new HttpError(409, 'El carrito ya no está disponible para finalizar la compra.')
    const invoiceNumber = `BS-${new Date().getFullYear()}-${String(orderId).padStart(8, '0')}`
    await connection.execute(
      `INSERT INTO invoices (
        order_id, invoice_number, subtotal, tax_rate, tax_amount, total,
        payment_method, payment_point, payment_status, billing_name, billing_email
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      [
        orderId, invoiceNumber, subtotal, taxRate, taxAmount, total,
        input.paymentMethod, input.paymentPoint, account.name, account.email,
      ],
    )
    await connection.commit()
    res.status(201).json({
      id: orderId,
      status: 'processing',
      items: cartItems.map((item) => ({
        productId: item.productId,
        name: item.name,
        unitPrice: toSafeAmount(BigInt(item.unitPrice)),
        quantity: item.quantity,
      })),
      invoice: {
        number: invoiceNumber,
        subtotal,
        taxRate,
        taxAmount,
        total,
        paymentMethod: 'cash',
        paymentPoint: input.paymentPoint,
        paymentStatus: 'pending',
        billingName: account.name,
        billingEmail: account.email,
        issuedAt: new Date().toISOString(),
      },
    })
  } catch (error) {
    await connection.rollback()
    throw error
  } finally {
    connection.release()
  }
}))

router.get('/orders/mine', requireAuth, asyncRoute(async (req, res) => {
  const [orders] = await pool.execute<(RowDataPacket & {
    id: number
    status: string
    total: number | string
    createdAt: string
    invoiceNumber: string | null
    subtotal: number | string | null
    taxRate: number | string | null
    taxAmount: number | string | null
    paymentMethod: string | null
    paymentPoint: string | null
    paymentStatus: string | null
    issuedAt: string | null
  })[]>(
    `SELECT o.id, o.status, o.total, o.created_at AS createdAt,
      i.invoice_number AS invoiceNumber, i.subtotal, i.tax_rate AS taxRate,
      i.tax_amount AS taxAmount, i.payment_method AS paymentMethod,
      i.payment_point AS paymentPoint, i.payment_status AS paymentStatus,
      i.issued_at AS issuedAt
     FROM orders o LEFT JOIN invoices i ON i.order_id = o.id
     WHERE o.user_id = ? AND o.status <> 'cart' ORDER BY o.created_at DESC`,
    [req.user!.id],
  )
  if (!orders.length) {
    res.json([])
    return
  }
  const [items] = await pool.execute<(RowDataPacket & {
    orderId: number
    productId: number
    name: string
    unitPrice: number | string
    quantity: number
  })[]>(
    `SELECT oi.order_id AS orderId, oi.product_id AS productId, oi.product_name AS name,
      oi.unit_price AS unitPrice, oi.quantity
     FROM order_items oi
     WHERE oi.order_id IN (${orders.map(() => '?').join(', ')})
     ORDER BY oi.id`,
    orders.map((order) => order.id),
  )
  const itemsByOrder = new Map<number, typeof items>()
  for (const item of items) {
    const orderItems = itemsByOrder.get(item.orderId) ?? []
    orderItems.push(item)
    itemsByOrder.set(item.orderId, orderItems)
  }
  res.json(orders.map((order) => ({
    id: order.id,
    status: toOrderStatus(order.status),
    total: toSafeAmount(BigInt(order.total)),
    createdAt: order.createdAt,
    invoiceNumber: order.invoiceNumber,
    subtotal: order.subtotal === null ? null : toSafeAmount(BigInt(order.subtotal)),
    taxRate: order.taxRate === null ? null : Number(order.taxRate),
    taxAmount: order.taxAmount === null ? null : toSafeAmount(BigInt(order.taxAmount)),
    paymentMethod: order.paymentMethod,
    paymentPoint: order.paymentPoint,
    paymentStatus: order.paymentStatus,
    issuedAt: order.issuedAt,
    items: (itemsByOrder.get(order.id) ?? []).map((item) => ({
      productId: item.productId,
      name: item.name,
      unitPrice: toSafeAmount(BigInt(item.unitPrice)),
      quantity: item.quantity,
    })),
  })))
}))

router.get('/orders/:id', requireAuth, asyncRoute(async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id)
  const [orders] = await pool.execute<(RowDataPacket & {
    userId: number
    status: string
    total: number | string
    shippingName: string
    shippingPhone: string
    department: string
    city: string
    address: string
    notes: string | null
    createdAt: string
  })[]>(
    `SELECT id, user_id AS userId, status, total,
      shipping_name AS shippingName, shipping_phone AS shippingPhone,
      shipping_department AS department, shipping_city AS city,
      shipping_address AS address, shipping_notes AS notes, created_at AS createdAt
     FROM orders WHERE id = ? AND status <> 'cart' LIMIT 1`,
    [id],
  )
  const order = orders[0]
  if (!order) throw new HttpError(404, 'No encontramos ese pedido.')
  if (order.userId !== req.user!.id && req.user!.role !== 'admin') throw new HttpError(403, 'No tienes acceso a este pedido.')
  const [items] = await pool.execute<(RowDataPacket & { unitPrice: number | string })[]>(
    `SELECT product_id AS productId, product_name AS name, unit_price AS unitPrice, quantity
     FROM order_items WHERE order_id = ? ORDER BY id`,
    [id],
  )
  const [invoices] = await pool.execute<RowDataPacket[]>(
    `SELECT invoice_number AS number, subtotal, tax_rate AS taxRate,
      tax_amount AS taxAmount, total, payment_method AS paymentMethod,
      payment_point AS paymentPoint, payment_status AS paymentStatus,
      billing_name AS billingName, billing_email AS billingEmail, issued_at AS issuedAt
     FROM invoices WHERE order_id = ? LIMIT 1`,
    [id],
  )
  const invoice = invoices[0]
  res.json({
    id: order.id,
    userId: order.userId,
    status: toOrderStatus(order.status),
    total: toSafeAmount(BigInt(order.total)),
    shippingName: order.shippingName,
    shippingPhone: order.shippingPhone,
    department: order.department,
    city: order.city,
    address: order.address,
    notes: order.notes,
    createdAt: order.createdAt,
    items: items.map((item) => ({ ...item, unitPrice: toSafeAmount(BigInt(item.unitPrice)) })),
    invoice: invoice ? {
      ...invoice,
      subtotal: toSafeAmount(BigInt(invoice.subtotal)),
      taxRate: Number(invoice.taxRate),
      taxAmount: toSafeAmount(BigInt(invoice.taxAmount)),
      total: toSafeAmount(BigInt(invoice.total)),
    } : null,
  })
}))

router.get('/orders', requireAuth, requireAdmin, asyncRoute(async (_req, res) => {
  const [orders] = await pool.execute<RowDataPacket[]>(
    `SELECT o.id, o.status, o.total,
      o.shipping_city AS city,
      o.created_at AS createdAt, u.name AS customerName, u.email AS customerEmail,
      i.invoice_number AS invoiceNumber, i.payment_status AS paymentStatus,
      COALESCE((
        SELECT GROUP_CONCAT(CONCAT(oi.product_name, ' x', oi.quantity) ORDER BY oi.id SEPARATOR ', ')
        FROM order_items oi
        WHERE oi.order_id = o.id
      ), 'Pedido') AS product
     FROM orders o JOIN users u ON u.id = o.user_id
     LEFT JOIN invoices i ON i.order_id = o.id
     WHERE o.status <> 'cart' ORDER BY o.created_at DESC LIMIT 200`,
  )
  res.json(orders.map((order) => ({
    ...order,
    total: toSafeAmount(BigInt(order.total)),
    status: toOrderStatus(String(order.status)),
  })))
}))

router.patch('/orders/:id/status', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id)
  const { status } = z.object({ status: z.enum(['processing', 'shipped', 'delivered', 'cancelled']) }).parse(req.body)
  const persistedStatus = status === 'processing' ? 'paid'
    : status === 'cancelled' ? 'cancelled' : 'fulfilled'
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const [orders] = await connection.execute<(RowDataPacket & { status: string })[]>(
      "SELECT status FROM orders WHERE id = ? AND status <> 'cart' FOR UPDATE",
      [id],
    )
    const currentStatus = orders[0]?.status
    if (!currentStatus) throw new HttpError(404, 'No encontramos ese pedido.')
    const transitions: Record<string, string[]> = {
      pending: ['paid', 'cancelled'],
      paid: ['fulfilled', 'cancelled'],
      fulfilled: [],
      cancelled: [],
    }
    if (!transitions[currentStatus]?.includes(persistedStatus)) throw new HttpError(409, 'Ese cambio de estado no está permitido.')
    if (persistedStatus === 'cancelled') {
      const [items] = await connection.execute<(RowDataPacket & { productId: number; quantity: number })[]>(
        'SELECT product_id AS productId, quantity FROM order_items WHERE order_id = ?',
        [id],
      )
      for (const item of items) {
        await connection.execute(
          'UPDATE products SET stock = stock + ?, sold_count = GREATEST(0, sold_count - ?) WHERE id = ?',
          [item.quantity, item.quantity, item.productId],
        )
      }
    }
    await connection.execute('UPDATE orders SET status = ? WHERE id = ?', [persistedStatus, id])
    await connection.commit()
    res.json({ id, status })
  } catch (error) {
    await connection.rollback()
    throw error
  } finally {
    connection.release()
  }
}))

router.post('/orders/:id/confirm-payment', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id)
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const [orders] = await connection.execute<(RowDataPacket & { status: string })[]>(
      "SELECT status FROM orders WHERE id = ? AND status <> 'cart' FOR UPDATE",
      [id],
    )
    const order = orders[0]
    if (!order) throw new HttpError(404, 'No encontramos ese pedido.')
    if (order.status === 'cancelled') throw new HttpError(409, 'No se puede confirmar el pago de un pedido cancelado.')

    const [invoices] = await connection.execute<(RowDataPacket & { paymentStatus: string })[]>(
      'SELECT payment_status AS paymentStatus FROM invoices WHERE order_id = ? FOR UPDATE',
      [id],
    )
    const invoice = invoices[0]
    if (!invoice) throw new HttpError(409, 'Este pedido no tiene una factura para confirmar.')
    if (invoice.paymentStatus === 'pending') {
      await connection.execute(
        "UPDATE invoices SET payment_status = 'paid' WHERE order_id = ? AND payment_status = 'pending'",
        [id],
      )
    } else if (invoice.paymentStatus !== 'paid') {
      throw new HttpError(409, 'Solo se pueden confirmar pagos que estén pendientes.')
    }

    await connection.commit()
    res.json({ id, paymentStatus: 'paid' })
  } catch (error) {
    await connection.rollback()
    throw error
  } finally {
    connection.release()
  }
}))

export function errorHandler(error: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (error instanceof z.ZodError) {
    res.status(400).json({
      error: 'Los datos enviados no son válidos.',
      details: error.issues.map(({ path, message }) => ({ field: path.join('.'), message })),
    })
    return
  }
  if (error instanceof HttpError) {
    res.status(error.status).json({ error: error.message })
    return
  }
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = String((error as { code?: string }).code ?? '')
    if (code === 'ER_DUP_ENTRY') {
      res.status(409).json({ error: 'Ya existe un registro con esos datos.' })
      return
    }
    if (['ER_BAD_FIELD_ERROR', 'ER_NO_SUCH_TABLE'].includes(code)) {
      const sqlMessage = 'sqlMessage' in error ? String(error.sqlMessage) : 'Sin detalle de MySQL'
      console.error('El esquema MySQL no coincide con el backend. Ejecuta SQL/01_schema.sql.', { code, sqlMessage })
      res.status(503).json({
        error: 'El esquema MySQL está desactualizado. Ejecuta SQL/01_schema.sql para crear las tablas faltantes y actualizar token_version; después reinicia la API. Ejecuta SQL/02_seed.sql solo si también necesitas cargar el catálogo.',
      })
      return
    }
    if (code === 'ER_NO_DEFAULT_FOR_FIELD') {
      res.status(503).json({
        error: 'El esquema de MySQL no coincide con el del proyecto. Crea la base con SQL/01_schema.sql y SQL/02_seed.sql, y reinicia la API.',
      })
      return
    }
    if (code === 'ER_ACCESS_DENIED_ERROR') {
      res.status(503).json({ error: 'MySQL rechazó el usuario o la clave. Revisa DB_USER y DB_PASSWORD en Backend/.env y reinicia la API.' })
      return
    }
    if (code === 'ER_BAD_DB_ERROR') {
      res.status(503).json({ error: 'La base de datos no existe. Ejecuta SQL/01_schema.sql y SQL/02_seed.sql, o revisa DB_NAME en Backend/.env.' })
      return
    }
    if (code === 'ECONNREFUSED') {
      res.status(503).json({ error: 'No se pudo conectar a MySQL. Verifica que esté encendido y revisa DB_HOST y DB_PORT en Backend/.env.' })
      return
    }
    if (['ECONNRESET', 'PROTOCOL_CONNECTION_LOST', 'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR', 'ETIMEDOUT'].includes(code)) {
      res.status(503).json({ error: 'La base de datos no está disponible en este momento.' })
      return
    }
  }
  console.error(error)
  res.status(500).json({ error: 'Ocurrió un error interno.' })
}
