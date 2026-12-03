import type { Connection, RowDataPacket } from 'mysql2/promise'

const columnRenames = {
  users: {
    id: 'id_user',
    name: 'name_user',
    email: 'email_user',
    password_hash: 'password_hash_user',
    role: 'role_user',
    phone: 'phone_user',
    active: 'active_user',
    terms_accepted_at: 'terms_accepted_at_user',
    created_at: 'created_at_user',
    wishlist_product_ids: 'wishlist_product_ids_user',
    token_version: 'token_version_user',
    security_question: 'security_question_user',
    security_answer_hash: 'security_answer_hash_user',
  },
  products: {
    id: 'id_product',
    name: 'name_products',
    category: 'category_products',
    price: 'price_products',
    stock: 'stock_products',
    description: 'description_products',
    image_url: 'image_url_products',
    gallery: 'gallery_products',
    specs: 'specs_products',
    badge: 'badge_products',
    sold_count: 'sold_count_products',
    active: 'active_products',
    created_at: 'created_at_products',
    updated_at: 'updated_at_products',
  },
  orders: {
    id: 'id_orders',
    user_id: 'user_id_orders',
    status: 'status_orders',
    total: 'total_orders',
    shipping_name: 'shipping_name_orders',
    shipping_phone: 'shipping_phone_orders',
    shipping_department: 'shipping_department_orders',
    shipping_city: 'shipping_city_orders',
    shipping_address: 'shipping_address_orders',
    shipping_notes: 'shipping_notes_orders',
    created_at: 'created_at_orders',
    updated_at: 'updated_at_orders',
  },
  order_items: {
    id: 'id_order_items',
    order_id: 'order_id_order_items',
    product_id: 'product_id_order_items',
    product_name: 'product_name_order_items',
    unit_price: 'unit_price_order_items',
    quantity: 'quantity_order_items',
  },
  invoices: {
    id: 'id_invoices',
    order_id: 'order_id_invoices',
    invoice_number: 'invoice_number_invoices',
    subtotal: 'subtotal_invoices',
    tax_rate: 'tax_rate_invoices',
    tax_amount: 'tax_amount_invoices',
    total: 'total_invoices',
    payment_method: 'payment_method_invoices',
    payment_point: 'payment_point_invoices',
    payment_status: 'payment_status_invoices',
    billing_name: 'billing_name_invoices',
    billing_email: 'billing_email_invoices',
    issued_at: 'issued_at_invoices',
  },
  service_appointments: {
    id: 'id_service_appointments',
    user_id: 'user_id_service_appointments',
    customer_name: 'customer_name_service_appointments',
    phone: 'phone_service_appointments',
    bike: 'bike_service_appointments',
    service_name: 'service_name_service_appointments',
    service_type: 'service_type_service_appointments',
    scheduled_at: 'scheduled_at_service_appointments',
    status: 'status_service_appointments',
    observations: 'observations_service_appointments',
    created_at: 'created_at_service_appointments',
    updated_at: 'updated_at_service_appointments',
  },
} as const

type TableName = keyof typeof columnRenames

async function getColumns(connection: Connection, table: string): Promise<Set<string>> {
  const [rows] = await connection.query<(RowDataPacket & { COLUMN_NAME: string })[]>(
    'SELECT COLUMN_NAME FROM information_schema.columns WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
    [table],
  )
  return new Set(rows.map((row) => row.COLUMN_NAME))
}

export async function migrateColumnNames(connection: Connection): Promise<void> {
  const [databaseRows] = await connection.query<(RowDataPacket & { databaseName: string | null })[]>(
    'SELECT DATABASE() AS databaseName',
  )
  if (databaseRows[0]?.databaseName !== 'bs_bike_store') {
    throw new Error('La migración de columnas requiere seleccionar bs_bike_store.')
  }

  const users = await getColumns(connection, 'users')
  if (!users.size) throw new Error('No existe la tabla users en bs_bike_store.')

  const addUserColumnIfMissing = async (legacyName: string, definition: string, renamedName: string): Promise<void> => {
    if (!users.has(legacyName) && !users.has(renamedName)) {
      await connection.query(`ALTER TABLE users ADD COLUMN \`${legacyName}\` ${definition}`)
      users.add(legacyName)
    }
  }
  await addUserColumnIfMissing('token_version', 'INT UNSIGNED NOT NULL DEFAULT 0', 'token_version_user')
  await addUserColumnIfMissing('security_question', 'VARCHAR(150) NULL', 'security_question_user')
  await addUserColumnIfMissing('security_answer_hash', 'VARCHAR(255) NULL', 'security_answer_hash_user')

  if (users.has('auth_version')) {
    const target = users.has('token_version_user')
      ? 'token_version_user'
      : users.has('token_version') ? 'token_version' : null
    if (!target) throw new Error('No se encontró una columna de versión de sesión para migrar auth_version.')
    await connection.query(
      `UPDATE users SET \`${target}\` = GREATEST(\`${target}\`, auth_version) WHERE \`${target}\` < auth_version`,
    )
    await connection.query('ALTER TABLE users DROP COLUMN auth_version')
    users.delete('auth_version')
  }

  const columnsByTable = new Map<TableName, Set<string>>()
  columnsByTable.set('users', users)
  for (const table of Object.keys(columnRenames).filter((name) => name !== 'users') as Exclude<TableName, 'users'>[]) {
    const columns = await getColumns(connection, table)
    if (!columns.size) throw new Error(`No existe la tabla ${table} en bs_bike_store.`)
    columnsByTable.set(table, columns)
  }

  for (const [table, renames] of Object.entries(columnRenames) as [TableName, typeof columnRenames[TableName]][]) {
    const columns = columnsByTable.get(table)!
    for (const [legacyName, renamedName] of Object.entries(renames)) {
      if (columns.has(legacyName) && columns.has(renamedName)) {
        throw new Error(`Migración detenida: ${table} contiene ambas columnas ${legacyName} y ${renamedName}.`)
      }
      if (columns.has(legacyName)) {
        await connection.query(`ALTER TABLE \`${table}\` RENAME COLUMN \`${legacyName}\` TO \`${renamedName}\``)
        columns.delete(legacyName)
        columns.add(renamedName)
      } else if (!columns.has(renamedName)) {
        throw new Error(`Migración detenida: falta la columna ${table}.${legacyName}.`)
      }
    }
  }
}
