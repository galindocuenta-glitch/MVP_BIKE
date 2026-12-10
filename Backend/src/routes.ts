import { Router, type NextFunction, type Request, type Response } from 'express'
import { rateLimit } from 'express-rate-limit'
import bcrypt from 'bcryptjs'
import { createHash } from 'node:crypto'
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { z } from 'zod'
import { ADDRESS_ERROR, isValidAddress } from './address.js'
import { createToken, requireAdmin, requireAuth, type AuthUser } from './auth.js'
import { pool } from './db.js'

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

const recoveryQuestions = [
  '¿Cuál fue el primer concierto, evento deportivo o película que viste solo?',
  '¿Cuál era el apodo interno de tu primer vehículo o bicicleta?',
  '¿Cuál era el nombre de tu juguete u objeto favorito antes de los 8 años?',
  '¿Cuál fue el nombre del proyecto o materia que más trabajo te costó aprobar?',
  '¿Cuál fue el primer plato que aprendiste a cocinar por tu cuenta?',
] as const

const MIN_PRODUCT_PRICE = 10_000
const MAX_PRODUCT_PRICE = 100_000_000
const MIN_PRODUCT_STOCK = 1
const MAX_PRODUCT_STOCK = 1_000
const MAX_PRODUCT_STOCK_CHARACTERS = String(MAX_PRODUCT_STOCK).length

const passwordSchema = z.string()
  .min(8, 'La contraseña debe tener mínimo 8 caracteres.')
  .max(72, 'La contraseña no puede superar 72 caracteres.')
  .regex(/[A-Z]/, 'Incluye una mayúscula.')
  .regex(/[a-z]/, 'Incluye una minúscula.')
  .regex(/[0-9]/, 'Incluye un número.')
  .regex(/[^A-Za-z0-9\s]/, 'Incluye un carácter especial.')

const registerSchema = z.object({
  name: z.string().trim().min(1, 'El nombre es obligatorio.').max(120, 'El nombre no puede superar 120 caracteres.'),
  email: z.string().trim().email('El correo ya está registrado o no tiene formato válido.').max(190, 'El correo no puede superar 190 caracteres.'),
  phone: z.string().regex(/^\d{10}$/, 'El teléfono debe tener 10 dígitos numéricos.'),
  password: passwordSchema,
  securityQuestion: z.enum(recoveryQuestions, { error: 'Selecciona una pregunta personal.' }),
  securityAnswer: z.string().trim().min(3, 'La respuesta debe tener mínimo 3 caracteres.').max(200, 'La respuesta no puede superar 200 caracteres.'),
  termsAccepted: z.literal(true, { error: 'Debes aceptar los términos y la política de privacidad.' }),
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
    z.number().int('El precio debe ser un número entero.').min(MIN_PRODUCT_PRICE, 'El precio mínimo es $10.000.').max(MAX_PRODUCT_PRICE, 'El precio máximo es $100.000.000.'),
  ),
  stock: z.union([
    z.number(),
    z.string().trim().min(1, 'El inventario debe ser un número entero.')
      .max(MAX_PRODUCT_STOCK_CHARACTERS, 'El inventario no puede superar 1.000 unidades.')
      .transform(Number),
  ]).pipe(
    z.number().int('El inventario debe ser un número entero.')
      .min(0, 'El inventario no puede ser negativo.')
      .max(MAX_PRODUCT_STOCK, 'El inventario no puede superar 1.000 unidades.'),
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
    address: z.string().trim().max(240).refine(isValidAddress, ADDRESS_ERROR),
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
const passwordRecoveryLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: 'draft-7', legacyHeaders: false })
const sessionCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  path: '/api',
}
function normalizeSecurityAnswer(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('es')
}

function securityAnswerHashInput(value: string): string {
  return createHash('sha256').update(normalizeSecurityAnswer(value)).digest('hex')
}

router.get('/health', asyncRoute(async (_req, res) => {
  await pool.query('SELECT 1')
  res.json({ status: 'ok', database: 'connected' })
}))

router.get('/admin/notifications', requireAuth, requireAdmin, asyncRoute(async (_req, res) => {
  const [rows] = await pool.execute<(RowDataPacket & {
    pendingOrders: number
    criticalProducts: number
  })[]>(`
    SELECT
      (SELECT COUNT(*)
       FROM orders o
       JOIN invoices i ON i.order_id_invoices = o.id_orders
       WHERE i.payment_status_invoices = 'pending' AND o.status_orders NOT IN ('cancelled', 'cart')) AS pendingOrders,
      (SELECT COUNT(*) FROM products WHERE active_products = 1 AND stock_products <= 3) AS criticalProducts
  `)
  const row = rows[0]
  res.json({
    pendingOrders: Number(row?.pendingOrders ?? 0),
    criticalProducts: Number(row?.criticalProducts ?? 0),
  })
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
    'SELECT id_user AS id FROM users WHERE email_user = ? LIMIT 1',
    [email],
  )
  if (existingUsers.length) {
    res.status(400).json({ errors: { email: 'El correo ya está registrado o no tiene formato válido.' } })
    return
  }
  const [passwordHash, securityAnswerHash] = await Promise.all([
    bcrypt.hash(input.password, 12),
    bcrypt.hash(securityAnswerHashInput(input.securityAnswer), 12),
  ])
  let result: ResultSetHeader
  try {
    ;[result] = await pool.execute<ResultSetHeader>(
      'INSERT INTO users (name_user, email_user, password_hash_user, phone_user, security_question_user, security_answer_hash_user, terms_accepted_at_user) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)',
      [input.name, email, passwordHash, input.phone, input.securityQuestion, securityAnswerHash],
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
    'SELECT id_user AS id, name_user AS name, email_user AS email, role_user AS role, password_hash_user AS password_hash, active_user AS active, token_version_user AS token_version FROM users WHERE email_user = ? LIMIT 1',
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

router.post('/auth/recovery-answer', passwordRecoveryLimiter, requireAuth, asyncRoute(async (req, res) => {
  const { password, securityQuestion, securityAnswer } = z.object({
    password: z.string().min(1).max(72),
    securityQuestion: z.enum(recoveryQuestions),
    securityAnswer: z.string().trim().min(3).max(200),
  }).parse(req.body)
  const [users] = await pool.execute<(RowDataPacket & { password_hash: string })[]>(
    'SELECT password_hash_user AS password_hash FROM users WHERE id_user = ? LIMIT 1',
    [req.user!.id],
  )
  const account = users[0]
  if (!account || !(await bcrypt.compare(password, account.password_hash))) {
    throw new HttpError(401, 'La contraseña actual no es correcta.')
  }
  const answerHash = await bcrypt.hash(securityAnswerHashInput(securityAnswer), 12)
  await pool.execute(
    'UPDATE users SET security_question_user = ?, security_answer_hash_user = ? WHERE id_user = ?',
    [securityQuestion, answerHash, req.user!.id],
  )
  res.json({ message: 'La respuesta de recuperación quedó guardada.' })
}))

router.post('/auth/recovery-question', passwordRecoveryLimiter, asyncRoute(async (req, res) => {
  const { email } = z.object({ email: z.string().trim().email().max(190) }).parse(req.body)
  const [users] = await pool.execute<(RowDataPacket & { security_question: string | null })[]>(
    'SELECT security_question_user AS security_question FROM users WHERE email_user = ? AND active_user = 1 LIMIT 1',
    [email.toLowerCase()],
  )
  const question = recoveryQuestions.find((candidate) => candidate === users[0]?.security_question) ?? recoveryQuestions[0]
  res.json({ question })
}))

router.post('/auth/reset-password', passwordRecoveryLimiter, asyncRoute(async (req, res) => {
  const { email, securityQuestion, securityAnswer, password } = z.object({
    email: z.string().trim().email().max(190),
    securityQuestion: z.enum(recoveryQuestions),
    securityAnswer: z.string().trim().min(3).max(200),
    password: passwordSchema,
  }).parse(req.body)
  const [users] = await pool.execute<(RowDataPacket & { id: number; security_question: string | null; security_answer_hash: string | null })[]>(
    'SELECT id_user AS id, security_question_user AS security_question, security_answer_hash_user AS security_answer_hash FROM users WHERE email_user = ? AND active_user = 1 LIMIT 1',
    [email.toLowerCase()],
  )
  const account = users[0]
  if (!account?.security_answer_hash || account.security_question !== securityQuestion || !(await bcrypt.compare(securityAnswerHashInput(securityAnswer), account.security_answer_hash))) {
    throw new HttpError(400, 'El correo o la respuesta no son correctos, o la cuenta aún no tiene respuesta configurada.')
  }

  const passwordHash = await bcrypt.hash(password, 12)
  await pool.execute(
    'UPDATE users SET password_hash_user = ?, token_version_user = token_version_user + 1 WHERE id_user = ?',
    [passwordHash, account.id],
  )
  res.clearCookie('bs-bike-store-session', sessionCookieOptions)
  res.json({ message: 'Tu contraseña fue restablecida. Ya puedes iniciar sesión.' })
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
    `SELECT p.id_product AS id, p.name_products AS name, p.category_products AS category,
      p.price_products AS price, p.image_url_products AS img, oi.quantity_order_items AS qty
     FROM orders o
     JOIN order_items oi ON oi.order_id_order_items = o.id_orders
     JOIN products p ON p.id_product = oi.product_id_order_items
     WHERE o.user_id_orders = ? AND o.status_orders = 'cart' ORDER BY oi.id_order_items`,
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
      'SELECT id_user AS id FROM users WHERE id_user = ? FOR UPDATE',
      [req.user!.id],
    )
    if (!users.length) throw new HttpError(401, 'La cuenta ya no está disponible.')
    const productIds = items.map((item) => item.productId).sort((a, b) => a - b)
    if (productIds.length) {
      const [products] = await connection.execute<(RowDataPacket & { id: number; stock: number })[]>(
        `SELECT id_product AS id, stock_products AS stock FROM products
           WHERE active_products = 1 AND id_product IN (${productIds.map(() => '?').join(', ')})
           ORDER BY id_product FOR UPDATE`,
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
      "SELECT id_orders AS id FROM orders WHERE user_id_orders = ? AND status_orders = 'cart' FOR UPDATE",
      [req.user!.id],
    )
    let cartOrderId = carts[0]?.id
    if (!items.length) {
      if (cartOrderId) await connection.execute('DELETE FROM orders WHERE id_orders = ?', [cartOrderId])
      await connection.commit()
      res.json({ ok: true })
      return
    }
    if (cartOrderId) {
      await connection.execute(
        `DELETE FROM order_items WHERE order_id_order_items = ? AND product_id_order_items NOT IN (${items.map(() => '?').join(', ')})`,
        [cartOrderId, ...items.map((item) => item.productId)],
      )
      await connection.execute('UPDATE orders SET updated_at_orders = CURRENT_TIMESTAMP WHERE id_orders = ?', [cartOrderId])
    } else {
      const [result] = await connection.execute<ResultSetHeader>(
        `INSERT INTO orders (
          user_id_orders, status_orders, total_orders, shipping_name_orders, shipping_phone_orders,
          shipping_department_orders, shipping_city_orders, shipping_address_orders, shipping_notes_orders
        ) VALUES (?, 'cart', 0, '', '', '', '', '', NULL)`,
        [req.user!.id],
      )
      cartOrderId = result.insertId
    }
    for (const item of items) {
      const [result] = await connection.execute<ResultSetHeader>(
        `INSERT INTO order_items (order_id_order_items, product_id_order_items, product_name_order_items, unit_price_order_items, quantity_order_items)
         SELECT ?, id_product, name_products, price_products, ? FROM products WHERE id_product = ? AND active_products = 1
         ON DUPLICATE KEY UPDATE
           product_name_order_items = VALUES(product_name_order_items),
           unit_price_order_items = VALUES(unit_price_order_items),
           quantity_order_items = VALUES(quantity_order_items)`,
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
    await connection.execute('SELECT id_user AS id FROM users WHERE id_user = ? FOR UPDATE', [userId])
    const [carts] = await connection.execute<(RowDataPacket & { id: number })[]>(
      "SELECT id_orders AS id FROM orders WHERE user_id_orders = ? AND status_orders = 'cart' FOR UPDATE",
      [userId],
    )
    if (carts[0]) {
      await connection.execute(
        'DELETE FROM order_items WHERE order_id_order_items = ? AND product_id_order_items = ?',
        [carts[0].id, productId],
      )
      const [remaining] = await connection.execute<RowDataPacket[]>(
        'SELECT id_order_items AS id FROM order_items WHERE order_id_order_items = ? LIMIT 1',
        [carts[0].id],
      )
      if (!remaining.length) await connection.execute('DELETE FROM orders WHERE id_orders = ?', [carts[0].id])
      else await connection.execute('UPDATE orders SET updated_at_orders = CURRENT_TIMESTAMP WHERE id_orders = ?', [carts[0].id])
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
    `SELECT p.id_product AS id, p.name_products AS name, p.category_products AS category,
      p.price_products AS price, p.stock_products AS stock, p.description_products AS description,
      p.image_url_products AS img, p.gallery_products AS gallery, p.specs_products AS specs,
      p.badge_products AS badge, p.sold_count_products AS soldCount,
      p.created_at_products AS createdAt
     FROM users u
     JOIN JSON_TABLE(u.wishlist_product_ids_user, '$[*]' COLUMNS (
       wishlist_position FOR ORDINALITY,
       product_id BIGINT UNSIGNED PATH '$'
     )) wishlist_item ON TRUE
     JOIN products p ON p.id_product = wishlist_item.product_id
     WHERE u.id_user = ? AND p.active_products = 1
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
      'SELECT wishlist_product_ids_user AS wishlistProductIds FROM users WHERE id_user = ? FOR UPDATE',
      [userId],
    )
    const account = users[0]
    if (!account) throw new HttpError(401, 'La cuenta ya no está disponible.')
    const [products] = await connection.execute<RowDataPacket[]>(
      'SELECT id_product AS id FROM products WHERE id_product = ? AND active_products = 1 FOR SHARE',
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
      'UPDATE users SET wishlist_product_ids_user = CAST(? AS JSON) WHERE id_user = ?',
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
      'SELECT wishlist_product_ids_user AS wishlistProductIds FROM users WHERE id_user = ? FOR UPDATE',
      [userId],
    )
    if (!users[0]) throw new HttpError(401, 'La cuenta ya no está disponible.')
    const wishlist = parseWishlistProductIds(users[0].wishlistProductIds)
    await connection.execute(
      'UPDATE users SET wishlist_product_ids_user = CAST(? AS JSON) WHERE id_user = ?',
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
    "SELECT id_user AS id, name_user AS name, email_user AS email, role_user AS role, DATE_FORMAT(created_at_user, '%Y-%m-%d') AS createdAt, active_user AS active FROM users WHERE role_user = 'admin' ORDER BY created_at_user DESC LIMIT 200",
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
    "INSERT INTO users (name_user, email_user, password_hash_user, role_user) VALUES (?, ?, ?, 'admin')",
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
        "SELECT id_user AS id FROM users WHERE role_user = 'admin' AND active_user = 1 FOR UPDATE",
      )
      if (admins.length <= 1) throw new HttpError(409, 'Debe permanecer al menos un administrador habilitado.')
    }
    const [result] = await connection.execute<ResultSetHeader>(
      "UPDATE users SET active_user = ? WHERE id_user = ? AND role_user = 'admin'",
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
    `SELECT u.id_user AS id, u.name_user AS name, u.email_user AS email,
      COALESCE(u.phone_user, '') AS phone, u.active_user AS active,
      COUNT(o.id_orders) AS orders, COALESCE(SUM(o.total_orders), 0) AS totalSpent,
      MAX(o.created_at_orders) AS lastOrder
     FROM users u LEFT JOIN orders o ON o.user_id_orders = u.id_user AND o.status_orders <> 'cart'
     WHERE u.role_user = 'client'
     GROUP BY u.id_user, u.name_user, u.email_user, u.phone_user, u.active_user
     ORDER BY u.created_at_user DESC LIMIT 500`,
  )
  res.json({ items: clients })
}))

router.get('/admin/customers/:userId/orders', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const userId = z.coerce.number().int().positive().parse(req.params.userId)
  const [customers] = await pool.execute<RowDataPacket[]>(
    "SELECT id_user AS id FROM users WHERE id_user = ? AND role_user = 'client' LIMIT 1",
    [userId],
  )
  if (!customers.length) throw new HttpError(404, 'No encontramos ese cliente.')
  const [orders] = await pool.execute<RowDataPacket[]>(
    `SELECT u.id_user AS userId, o.id_orders AS id, o.status_orders AS status,
      o.total_orders AS total, o.created_at_orders AS createdAt,
      JSON_ARRAYAGG(JSON_OBJECT(
        'productId', oi.product_id_order_items,
        'name', oi.product_name_order_items,
        'quantity', oi.quantity_order_items,
        'unitPrice', oi.unit_price_order_items
      )) AS items
     FROM users u
     JOIN orders o ON o.user_id_orders = u.id_user
     JOIN order_items oi ON oi.order_id_order_items = o.id_orders
     WHERE u.id_user = ? AND o.status_orders <> 'cart'
     GROUP BY u.id_user, o.id_orders, o.status_orders, o.total_orders, o.created_at_orders
     ORDER BY o.created_at_orders DESC`,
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
        COALESCE((SELECT SUM(total_orders) FROM orders WHERE status_orders NOT IN ('cancelled', 'cart')), 0) AS totalRevenue,
        COALESCE((
          SELECT COUNT(*)
          FROM orders o
          JOIN invoices i ON i.order_id_invoices = o.id_orders
          WHERE i.payment_status_invoices = 'pending' AND o.status_orders NOT IN ('cancelled', 'cart')
        ), 0) AS pendingOrders,
        COALESCE((SELECT COUNT(*) FROM products WHERE active_products = 1 AND stock_products <= 5), 0) AS criticalProducts,
        COALESCE((SELECT COUNT(*) FROM users WHERE role_user = 'client' AND active_user = 1), 0) AS totalClients
    `)

    const [recentRows] = await pool.execute<RowDataPacket[]>(`
      SELECT
        u.id_user AS id,
        u.name_user AS name,
        u.email_user AS email,
        MAX(o.created_at_orders) AS lastOrderAt,
        COUNT(o.id_orders) AS orders
      FROM users u
      LEFT JOIN orders o ON o.user_id_orders = u.id_user AND o.status_orders <> 'cart'
      WHERE u.role_user = 'client' AND u.active_user = 1
      GROUP BY u.id_user, u.name_user, u.email_user
      ORDER BY MAX(o.created_at_orders) DESC, u.created_at_user DESC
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
    password: passwordSchema,
    phone: z.string().trim().min(7).max(30),
    termsAccepted: z.literal(true, { error: 'Debes registrar la aceptación de términos y privacidad.' }),
  }).parse(req.body)
  const passwordHash = await bcrypt.hash(client.password, 12)
  const [result] = await pool.execute<ResultSetHeader>(
    'INSERT INTO users (name_user, email_user, password_hash_user, phone_user, terms_accepted_at_user) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)',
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
    "UPDATE users SET active_user = ? WHERE id_user = ? AND role_user = 'client'",
    [active, id],
  )
  if (!result.affectedRows) throw new HttpError(404, 'No encontramos ese cliente.')
  res.json({ id, active })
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
  const conditions = ['p.active_products = 1']
  const values: (string | number)[] = []
  if (querySchema.category && querySchema.category !== 'Todas') {
    conditions.push('p.category_products = ?')
    values.push(querySchema.category)
  }
  if (querySchema.search) {
    conditions.push('(p.name_products LIKE ? OR p.description_products LIKE ?)')
    values.push(`%${querySchema.search}%`, `%${querySchema.search}%`)
  }
  const effectivePrice = 'p.price_products'
  if (querySchema.minPrice !== undefined) { conditions.push(`${effectivePrice} >= ?`); values.push(querySchema.minPrice) }
  if (querySchema.maxPrice !== undefined) { conditions.push(`${effectivePrice} <= ?`); values.push(querySchema.maxPrice) }
  const orderBy = {
    relevance: 'p.created_at_products DESC',
    price_asc: `${effectivePrice} ASC`,
    price_desc: `${effectivePrice} DESC`,
    newest: 'p.created_at_products DESC',
    popular: 'p.sold_count_products DESC, p.created_at_products DESC',
  }[querySchema.sort]
  const where = conditions.join(' AND ')
  const offset = (querySchema.page - 1) * querySchema.limit
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT p.id_product AS id, p.name_products AS name, p.category_products AS category,
      ${effectivePrice} AS price, p.stock_products AS stock, p.description_products AS description,
      p.image_url_products AS img, p.gallery_products AS gallery, p.specs_products AS specs,
      p.badge_products AS badge, p.sold_count_products AS soldCount,
      p.created_at_products AS createdAt
     FROM products p
     WHERE ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
    [...values, querySchema.limit, offset],
  )
  const [countRows] = await pool.execute<(RowDataPacket & { total: number })[]>(
    `SELECT COUNT(*) AS total FROM products p WHERE ${where}`,
    values,
  )
  res.json({ items: rows, page: querySchema.page, limit: querySchema.limit, total: countRows[0].total })
}))

router.get('/products/:id', asyncRoute(async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id)
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT p.id_product AS id, p.name_products AS name, p.category_products AS category,
      p.price_products AS price, p.stock_products AS stock, p.description_products AS description,
      p.image_url_products AS img, p.gallery_products AS gallery, p.specs_products AS specs,
      p.badge_products AS badge, p.sold_count_products AS soldCount,
      p.created_at_products AS createdAt
     FROM products p WHERE p.id_product = ? AND p.active_products = 1 LIMIT 1`,
    [id],
  )
  if (!rows[0]) throw new HttpError(404, 'No encontramos ese producto.')
  res.json(rows[0])
}))

router.post('/products', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const product = productSchema.parse(req.body)
  if (product.stock < MIN_PRODUCT_STOCK) throw new HttpError(400, 'El inventario mínimo es 1 unidad.')
  const [result] = await pool.execute<ResultSetHeader>(
    'INSERT INTO products (name_products, category_products, price_products, stock_products, description_products, image_url_products, gallery_products, specs_products, badge_products, active_products) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [product.name, product.category, product.price, product.stock, product.description, product.imageUrl ?? null, JSON.stringify(product.gallery), JSON.stringify(product.specs), product.badge ?? null, product.active],
  )
  res.status(201).json({ id: result.insertId, ...product })
}))

router.patch('/products/:id', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id)
  const patch = productSchema.partial().parse(req.body)
  const columns: Record<string, string> = {
    name: 'name_products', category: 'category_products', price: 'price_products',
    stock: 'stock_products', description: 'description_products', imageUrl: 'image_url_products',
    gallery: 'gallery_products', specs: 'specs_products', badge: 'badge_products',
    active: 'active_products',
  }
  const entries = Object.entries(patch)
  if (!entries.length) throw new HttpError(400, 'Debes enviar al menos un campo para actualizar.')
  const assignments = entries.map(([key]) => `\`${columns[key]}\` = ?`).join(', ')
  const [result] = await pool.execute<ResultSetHeader>(
    `UPDATE products SET ${assignments} WHERE id_product = ?`,
    [...entries.map(([key, value]) => key === 'gallery' || key === 'specs' ? JSON.stringify(value) : value), id],
  )
  if (!result.affectedRows) throw new HttpError(404, 'No encontramos ese producto.')
  res.json({ id, ...patch })
}))

router.delete('/products/:id', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const id = z.coerce.number().int().positive().parse(req.params.id)
  const [result] = await pool.execute<ResultSetHeader>('UPDATE products SET active_products = 0 WHERE id_product = ?', [id])
  if (!result.affectedRows) throw new HttpError(404, 'No encontramos ese producto.')
  res.status(204).end()
}))

router.get('/admin/products', requireAuth, requireAdmin, asyncRoute(async (_req, res) => {
  const [products] = await pool.execute<RowDataPacket[]>(
    `SELECT p.id_product AS id, p.name_products AS name, p.category_products AS category,
      p.price_products AS price, p.stock_products AS stock, p.description_products AS description,
      p.image_url_products AS img, p.gallery_products AS gallery, p.specs_products AS specs,
      p.badge_products AS badge, p.active_products AS active, p.sold_count_products AS soldCount
     FROM products p
     ORDER BY p.created_at_products DESC LIMIT 100`,
  )
  res.json({ items: products })
}))

router.post('/orders', requireAuth, asyncRoute(async (req, res) => {
  const input = orderSchema.parse(req.body)
  const connection = await pool.getConnection()
  try {
    await connection.beginTransaction()
    const [users] = await connection.execute<(RowDataPacket & { name: string; email: string })[]>(
      'SELECT name_user AS name, email_user AS email FROM users WHERE id_user = ? FOR UPDATE',
      [req.user!.id],
    )
    const account = users[0]
    if (!account) throw new HttpError(401, 'La cuenta ya no está disponible.')
    const [carts] = await connection.execute<(RowDataPacket & { id: number })[]>(
      "SELECT id_orders AS id FROM orders WHERE user_id_orders = ? AND status_orders = 'cart' FOR UPDATE",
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
          user_id_orders, status_orders, total_orders, shipping_name_orders, shipping_phone_orders,
          shipping_department_orders, shipping_city_orders, shipping_address_orders, shipping_notes_orders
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
    })[]>(
      `SELECT p.id_product AS id, p.name_products AS name,
        p.price_products AS price, p.stock_products AS stock
       FROM products p
       WHERE p.active_products = 1 AND p.id_product IN (${productIds.map(() => '?').join(', ')})
       ORDER BY p.id_product FOR UPDATE`,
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
      `DELETE FROM order_items WHERE order_id_order_items = ? AND product_id_order_items NOT IN (${itemIds.map(() => '?').join(', ')})`,
      [orderId, ...itemIds],
    )
    for (const item of normalizedItems) {
      const product = productsById.get(item.productId)
      if (!product) throw new HttpError(400, `El producto ${item.productId} ya no está disponible.`)
      const unitPrice = toSafeAmount(BigInt(product.price))
      await connection.execute(
        `INSERT INTO order_items (order_id_order_items, product_id_order_items, product_name_order_items, unit_price_order_items, quantity_order_items)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           product_name_order_items = VALUES(product_name_order_items),
           unit_price_order_items = VALUES(unit_price_order_items),
           quantity_order_items = VALUES(quantity_order_items)`,
        [orderId, item.productId, product.name, unitPrice, item.quantity],
      )
    }
    const [cartItems] = await connection.execute<(RowDataPacket & {
      productId: number
      name: string
      unitPrice: number | string
      quantity: number
    })[]>(
      `SELECT oi.product_id_order_items AS productId,
        oi.product_name_order_items AS name, oi.unit_price_order_items AS unitPrice,
        oi.quantity_order_items AS quantity
       FROM order_items oi
       WHERE oi.order_id_order_items = ? ORDER BY oi.product_id_order_items FOR UPDATE`,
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
        `UPDATE products SET stock_products = stock_products - ?,
          sold_count_products = sold_count_products + ?
         WHERE id_product = ? AND stock_products >= ?`,
        [item.quantity, item.quantity, item.productId, item.quantity],
      )
      if (result.affectedRows !== 1) throw new HttpError(409, 'El inventario cambió durante el checkout. Inténtalo nuevamente.')
    }
    const [orderUpdate] = await connection.execute<ResultSetHeader>(
      `UPDATE orders SET status_orders = 'paid', total_orders = ?, shipping_name_orders = ?,
        shipping_phone_orders = ?, shipping_department_orders = ?, shipping_city_orders = ?,
        shipping_address_orders = ?, shipping_notes_orders = ?
       WHERE id_orders = ? AND status_orders = 'cart'`,
      [
        total, input.shipping.name, input.shipping.phone, input.shipping.department,
        input.shipping.city, input.shipping.address, input.shipping.notes ?? null, orderId,
      ],
    )
    if (orderUpdate.affectedRows !== 1) throw new HttpError(409, 'El carrito ya no está disponible para finalizar la compra.')
    const invoiceNumber = `BS-${new Date().getFullYear()}-${String(orderId).padStart(8, '0')}`
    await connection.execute(
      `INSERT INTO invoices (
        order_id_invoices, invoice_number_invoices, subtotal_invoices, tax_rate_invoices,
        tax_amount_invoices, total_invoices, payment_method_invoices, payment_point_invoices,
        payment_status_invoices, billing_name_invoices, billing_email_invoices
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?)`,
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
        paymentStatus: 'paid',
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
    `SELECT o.id_orders AS id, o.status_orders AS status, o.total_orders AS total,
      o.created_at_orders AS createdAt,
      i.invoice_number_invoices AS invoiceNumber, i.subtotal_invoices AS subtotal,
      i.tax_rate_invoices AS taxRate, i.tax_amount_invoices AS taxAmount,
      i.payment_method_invoices AS paymentMethod, i.payment_point_invoices AS paymentPoint,
      i.payment_status_invoices AS paymentStatus, i.issued_at_invoices AS issuedAt
     FROM orders o LEFT JOIN invoices i ON i.order_id_invoices = o.id_orders
     WHERE o.user_id_orders = ? AND o.status_orders <> 'cart' ORDER BY o.created_at_orders DESC`,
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
    `SELECT oi.order_id_order_items AS orderId, oi.product_id_order_items AS productId,
      oi.product_name_order_items AS name, oi.unit_price_order_items AS unitPrice,
      oi.quantity_order_items AS quantity
     FROM order_items oi
     WHERE oi.order_id_order_items IN (${orders.map(() => '?').join(', ')})
     ORDER BY oi.id_order_items`,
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
    `SELECT id_orders AS id, user_id_orders AS userId, status_orders AS status,
      total_orders AS total, shipping_name_orders AS shippingName,
      shipping_phone_orders AS shippingPhone, shipping_department_orders AS department,
      shipping_city_orders AS city, shipping_address_orders AS address,
      shipping_notes_orders AS notes, created_at_orders AS createdAt
     FROM orders WHERE id_orders = ? AND status_orders <> 'cart' LIMIT 1`,
    [id],
  )
  const order = orders[0]
  if (!order) throw new HttpError(404, 'No encontramos ese pedido.')
  if (order.userId !== req.user!.id && req.user!.role !== 'admin') throw new HttpError(403, 'No tienes acceso a este pedido.')
  const [items] = await pool.execute<(RowDataPacket & { unitPrice: number | string })[]>(
    `SELECT product_id_order_items AS productId, product_name_order_items AS name,
      unit_price_order_items AS unitPrice, quantity_order_items AS quantity
     FROM order_items WHERE order_id_order_items = ? ORDER BY id_order_items`,
    [id],
  )
  const [invoices] = await pool.execute<RowDataPacket[]>(
    `SELECT invoice_number_invoices AS number, subtotal_invoices AS subtotal,
      tax_rate_invoices AS taxRate, tax_amount_invoices AS taxAmount,
      total_invoices AS total, payment_method_invoices AS paymentMethod,
      payment_point_invoices AS paymentPoint, payment_status_invoices AS paymentStatus,
      billing_name_invoices AS billingName, billing_email_invoices AS billingEmail,
      issued_at_invoices AS issuedAt
     FROM invoices WHERE order_id_invoices = ? LIMIT 1`,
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
    `SELECT o.id_orders AS id, o.status_orders AS status, o.total_orders AS total,
      o.shipping_city_orders AS city,
      o.created_at_orders AS createdAt, u.name_user AS customerName, u.email_user AS customerEmail,
      i.invoice_number_invoices AS invoiceNumber, i.payment_status_invoices AS paymentStatus,
      COALESCE((
        SELECT GROUP_CONCAT(CONCAT(oi.product_name_order_items, ' x', oi.quantity_order_items)
          ORDER BY oi.id_order_items SEPARATOR ', ')
        FROM order_items oi
        WHERE oi.order_id_order_items = o.id_orders
      ), 'Pedido') AS product
     FROM orders o JOIN users u ON u.id_user = o.user_id_orders
     LEFT JOIN invoices i ON i.order_id_invoices = o.id_orders
     WHERE o.status_orders <> 'cart' ORDER BY o.created_at_orders DESC LIMIT 200`,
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
      "SELECT status_orders AS status FROM orders WHERE id_orders = ? AND status_orders <> 'cart' FOR UPDATE",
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
        'SELECT product_id_order_items AS productId, quantity_order_items AS quantity FROM order_items WHERE order_id_order_items = ?',
        [id],
      )
      for (const item of items) {
        await connection.execute(
          `UPDATE products SET stock_products = stock_products + ?,
            sold_count_products = GREATEST(0, sold_count_products - ?) WHERE id_product = ?`,
          [item.quantity, item.quantity, item.productId],
        )
      }
    }
    await connection.execute('UPDATE orders SET status_orders = ? WHERE id_orders = ?', [persistedStatus, id])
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
      "SELECT status_orders AS status FROM orders WHERE id_orders = ? AND status_orders <> 'cart' FOR UPDATE",
      [id],
    )
    const order = orders[0]
    if (!order) throw new HttpError(404, 'No encontramos ese pedido.')
    if (order.status === 'cancelled') throw new HttpError(409, 'No se puede confirmar el pago de un pedido cancelado.')

    const [invoices] = await connection.execute<(RowDataPacket & { paymentStatus: string })[]>(
      'SELECT payment_status_invoices AS paymentStatus FROM invoices WHERE order_id_invoices = ? FOR UPDATE',
      [id],
    )
    const invoice = invoices[0]
    if (!invoice) throw new HttpError(409, 'Este pedido no tiene una factura para confirmar.')
    if (invoice.paymentStatus === 'pending') {
      await connection.execute(
        "UPDATE invoices SET payment_status_invoices = 'paid' WHERE order_id_invoices = ? AND payment_status_invoices = 'pending'",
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
      console.error('El esquema MySQL no coincide con el backend. Ejecuta pnpm run db:init desde Backend/.', { code, sqlMessage })
      res.status(503).json({
        error: 'El esquema MySQL está desactualizado. Desde Backend/, ejecuta pnpm run db:init y reinicia la API. El comando aplica el esquema y carga el catálogo inicial.',
      })
      return
    }
    if (code === 'ER_NO_DEFAULT_FOR_FIELD') {
      res.status(503).json({
        error: 'El esquema de MySQL no coincide con el del proyecto. Desde Backend/, ejecuta pnpm run db:init y reinicia la API.',
      })
      return
    }
    if (code === 'ER_ACCESS_DENIED_ERROR') {
      res.status(503).json({ error: 'MySQL rechazó el usuario o la clave. Revisa DB_USER y DB_PASSWORD en Backend/.env y reinicia la API.' })
      return
    }
    if (code === 'ER_BAD_DB_ERROR') {
      res.status(503).json({ error: 'La base de datos no existe. Desde Backend/, ejecuta pnpm run db:init y revisa DB_NAME en Backend/.env.' })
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
