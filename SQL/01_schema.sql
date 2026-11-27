-- Esquema completo de BS Bike Store (instalación nueva).
-- Orden de ejecución:  1) 01_schema.sql   2) 02_seed.sql   3) pnpm run admin:create (en Backend/)
-- Orden de tablas: users, password_reset_tokens, offers, products, orders, order_items, invoices,
--                  service_appointments, chat_sessions, chat_messages.
CREATE DATABASE IF NOT EXISTS bs_bike_store
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;

USE bs_bike_store;

CREATE TABLE IF NOT EXISTS users (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  email VARCHAR(190) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  role ENUM('client', 'admin') NOT NULL DEFAULT 'client',
  phone VARCHAR(30) NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  terms_accepted_at TIMESTAMP NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  wishlist_product_ids JSON NOT NULL DEFAULT (JSON_ARRAY()),
  token_version INT UNSIGNED NOT NULL DEFAULT 0
) ENGINE=InnoDB;

-- También actualiza instalaciones existentes que todavía usan auth_version.
SET @token_version_exists = (
  SELECT COUNT(*)
  FROM information_schema.columns
  WHERE table_schema = DATABASE()
    AND table_name = 'users'
    AND column_name = 'token_version'
);
SET @add_token_version_sql = IF(
  @token_version_exists = 0,
  'ALTER TABLE users ADD COLUMN token_version INT UNSIGNED NOT NULL DEFAULT 0',
  'SELECT 1'
);
PREPARE add_token_version_stmt FROM @add_token_version_sql;
EXECUTE add_token_version_stmt;
DEALLOCATE PREPARE add_token_version_stmt;

SET @auth_version_exists = (
  SELECT COUNT(*)
  FROM information_schema.columns
  WHERE table_schema = DATABASE()
    AND table_name = 'users'
    AND column_name = 'auth_version'
);
SET @migrate_auth_version_sql = IF(
  @auth_version_exists > 0,
  'UPDATE users SET token_version = GREATEST(token_version, auth_version) WHERE id > 0 AND token_version < auth_version',
  'SELECT 1'
);
PREPARE migrate_auth_version_stmt FROM @migrate_auth_version_sql;
EXECUTE migrate_auth_version_stmt;
DEALLOCATE PREPARE migrate_auth_version_stmt;

SET @drop_auth_version_sql = IF(
  @auth_version_exists > 0,
  'ALTER TABLE users DROP COLUMN auth_version',
  'SELECT 1'
);
PREPARE drop_auth_version_stmt FROM @drop_auth_version_sql;
EXECUTE drop_auth_version_stmt;
DEALLOCATE PREPARE drop_auth_version_stmt;

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL,
  token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  expires_at DATETIME NOT NULL,
  used_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_password_reset_tokens_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE KEY uq_password_reset_tokens_hash (token_hash),
  INDEX idx_password_reset_tokens_user_state (user_id, used_at, expires_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS offers (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  title VARCHAR(120) NOT NULL,
  discount TINYINT UNSIGNED NOT NULL,
  code VARCHAR(40) NOT NULL UNIQUE,
  valid_from DATE NOT NULL DEFAULT '2000-01-01',
  valid_until DATE NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT chk_offers_discount CHECK (discount BETWEEN 1 AND 100),
  INDEX idx_offers_active (active, valid_from, valid_until)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS products (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(180) NOT NULL,
  category VARCHAR(80) NOT NULL,
  price BIGINT UNSIGNED NOT NULL,
  stock INT UNSIGNED NOT NULL DEFAULT 0,
  description TEXT NOT NULL,
  image_url MEDIUMTEXT NULL,
  gallery JSON NOT NULL,
  specs JSON NOT NULL,
  offer_id BIGINT UNSIGNED NULL,
  badge VARCHAR(80) NULL,
  sold_count INT UNSIGNED NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_products_offer FOREIGN KEY (offer_id) REFERENCES offers(id) ON DELETE SET NULL,
  INDEX idx_products_offer (offer_id),
  INDEX idx_products_catalog (active, category, price),
  INDEX idx_products_popular (active, sold_count)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS orders (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL,
  status ENUM('cart', 'pending', 'paid', 'fulfilled', 'cancelled') NOT NULL DEFAULT 'pending',
  total BIGINT UNSIGNED NOT NULL DEFAULT 0,
  shipping_name VARCHAR(120) NOT NULL DEFAULT '',
  shipping_phone VARCHAR(30) NOT NULL DEFAULT '',
  shipping_department VARCHAR(100) NOT NULL DEFAULT '',
  shipping_city VARCHAR(100) NOT NULL DEFAULT '',
  shipping_address VARCHAR(240) NOT NULL DEFAULT '',
  shipping_notes VARCHAR(500) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT,
  INDEX idx_orders_user_status_date (user_id, status, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS order_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  order_id BIGINT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  product_name VARCHAR(180) NOT NULL,
  unit_price BIGINT UNSIGNED NOT NULL,
  quantity SMALLINT UNSIGNED NOT NULL,
  CONSTRAINT fk_order_items_order FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
  CONSTRAINT fk_order_items_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT,
  CONSTRAINT chk_order_items_quantity CHECK (quantity > 0),
  UNIQUE KEY uq_order_items_order_product (order_id, product_id),
  INDEX idx_order_items_order (order_id),
  INDEX idx_order_items_product_order (product_id, order_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS invoices (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  order_id BIGINT UNSIGNED NOT NULL UNIQUE,
  invoice_number VARCHAR(32) NOT NULL UNIQUE,
  subtotal BIGINT UNSIGNED NOT NULL,
  tax_rate DECIMAL(5,2) NOT NULL,
  tax_amount BIGINT UNSIGNED NOT NULL,
  total BIGINT UNSIGNED NOT NULL,
  payment_method ENUM('cash') NOT NULL,
  payment_point ENUM('efecty', 'baloto', 'superpagos', 'tienda') NOT NULL,
  payment_status ENUM('pending', 'paid', 'failed', 'refunded') NOT NULL DEFAULT 'pending',
  billing_name VARCHAR(120) NOT NULL,
  billing_email VARCHAR(190) NOT NULL,
  issued_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_invoices_order FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE RESTRICT,
  CONSTRAINT chk_invoices_total CHECK (subtotal + tax_amount = total),
  INDEX idx_invoices_issued (issued_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS service_appointments (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NULL,
  customer_name VARCHAR(120) NOT NULL,
  phone VARCHAR(15) NOT NULL,
  bike VARCHAR(120) NOT NULL,
  service_name VARCHAR(120) NOT NULL,
  service_type VARCHAR(80) NULL,
  scheduled_at DATETIME NOT NULL,
  status ENUM('pending', 'in_progress', 'completed', 'cancelled') NOT NULL DEFAULT 'pending',
  observations VARCHAR(500) NOT NULL DEFAULT '',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_service_appointments_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT,
  INDEX idx_service_appointments_user_schedule (user_id, scheduled_at),
  INDEX idx_service_appointments_schedule (scheduled_at, status),
  INDEX idx_service_appointments_status (status, scheduled_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS chat_sessions (
  session_id CHAR(36) NOT NULL PRIMARY KEY,
  user_id BIGINT UNSIGNED NULL,
  escalation_requested BOOLEAN NOT NULL DEFAULT FALSE,
  contact_name VARCHAR(120) NULL,
  contact_email VARCHAR(190) NULL,
  contact_phone VARCHAR(15) NULL,
  escalation_request VARCHAR(1000) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_chat_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE KEY uq_chat_sessions_user_id (user_id),
  INDEX idx_chat_sessions_user_updated (user_id, updated_at),
  INDEX idx_chat_sessions_escalation (escalation_requested, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS chat_messages (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  session_id CHAR(36) NOT NULL,
  sender ENUM('user', 'assistant') NOT NULL,
  message TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_chat_messages_session FOREIGN KEY (session_id) REFERENCES chat_sessions(session_id) ON DELETE CASCADE,
  INDEX idx_chat_messages_session_order (session_id, id)
) ENGINE=InnoDB;
