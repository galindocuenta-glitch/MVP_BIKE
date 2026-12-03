import 'dotenv/config'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import mysql from 'mysql2/promise'
import { migrateColumnNames } from '../migrate-column-names.js'

const database = process.env.DB_NAME ?? 'bs_bike_store'
if (database !== 'bs_bike_store') {
  throw new Error('Los scripts SQL iniciales crean bs_bike_store; configura DB_NAME=bs_bike_store antes de ejecutar db:init.')
}

const port = Number(process.env.DB_PORT ?? 3306)
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('DB_PORT debe ser un puerto valido entre 1 y 65535.')
}

if (process.env.DB_SSL !== undefined && !['true', 'false'].includes(process.env.DB_SSL)) {
  throw new Error('DB_SSL debe ser true o false.')
}

const scriptDirectory = dirname(fileURLToPath(import.meta.url))
const projectRoot = resolve(scriptDirectory, '../../../')
const useSsl = process.env.DB_SSL === 'true'
const connection = await mysql.createConnection({
  host: process.env.DB_HOST ?? 'localhost',
  port,
  user: process.env.DB_USER ?? 'root',
  password: process.env.DB_PASSWORD ?? '',
  multipleStatements: true,
  ...(useSsl ? { ssl: { rejectUnauthorized: true } } : {}),
})

try {
  const schema = await readFile(resolve(projectRoot, 'SQL', '01_schema.sql'), 'utf8')
  await connection.query(schema)
  console.log('01_schema.sql: ejecutado correctamente.')
  await migrateColumnNames(connection)
  console.log('Nombres de columnas: migrados correctamente.')
  const seed = await readFile(resolve(projectRoot, 'SQL', '02_seed.sql'), 'utf8')
  await connection.query(seed)
  console.log('02_seed.sql: ejecutado correctamente.')
  console.log('Base de datos bs_bike_store lista para iniciar la API.')
} finally {
  await connection.end()
}
