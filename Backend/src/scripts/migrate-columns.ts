import 'dotenv/config'
import mysql from 'mysql2/promise'
import { migrateColumnNames } from '../migrate-column-names.js'

const database = process.env.DB_NAME ?? 'bs_bike_store'
if (database !== 'bs_bike_store') {
  throw new Error('La migración requiere DB_NAME=bs_bike_store.')
}

const connection = await mysql.createConnection({
  host: process.env.DB_HOST ?? 'localhost',
  port: Number(process.env.DB_PORT ?? 3306),
  user: process.env.DB_USER ?? 'root',
  password: process.env.DB_PASSWORD ?? '',
  database,
  ...(process.env.DB_SSL === 'true' ? { ssl: { rejectUnauthorized: true } } : {}),
})

try {
  await migrateColumnNames(connection)
  console.log('Nombres de columnas migrados correctamente; los datos se conservaron.')
} finally {
  await connection.end()
}
