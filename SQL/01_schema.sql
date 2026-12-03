-- Esquema completo de BS Bike Store (instalación nueva).
-- Orden recomendado:  pnpm run db:init  y luego  pnpm run admin:create (en Backend/).
-- Orden de tablas: users, products, orders, order_items, invoices, service_appointments.
CREATE DATABASE IF NOT EXISTS bs_bike_store
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;

USE bs_bike_store;

DROP TABLE IF EXISTS chat_messages;
DROP TABLE IF EXISTS chat_sessions;
DROP TABLE IF EXISTS password_reset_tokens;

CREATE TABLE IF NOT EXISTS users (
  id_user BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name_user VARCHAR(120) NOT NULL,
  email_user VARCHAR(190) NOT NULL UNIQUE,
  password_hash_user VARCHAR(255) NOT NULL,
  role_user ENUM('client', 'admin') NOT NULL DEFAULT 'client',
  phone_user VARCHAR(30) NULL,
  active_user BOOLEAN NOT NULL DEFAULT TRUE,
  terms_accepted_at_user TIMESTAMP NULL,
  created_at_user TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  wishlist_product_ids_user JSON NOT NULL DEFAULT (JSON_ARRAY()),
  token_version_user INT UNSIGNED NOT NULL DEFAULT 0,
  security_question_user VARCHAR(150) NULL,
  security_answer_hash_user VARCHAR(255) NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS products (
  id_product BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name_products VARCHAR(180) NOT NULL,
  category_products VARCHAR(80) NOT NULL,
  price_products BIGINT UNSIGNED NOT NULL,
  stock_products INT UNSIGNED NOT NULL DEFAULT 0,
  description_products TEXT NOT NULL,
  image_url_products MEDIUMTEXT NULL,
  gallery_products JSON NOT NULL,
  specs_products JSON NOT NULL,
  badge_products VARCHAR(80) NULL,
  sold_count_products INT UNSIGNED NOT NULL DEFAULT 0,
  active_products BOOLEAN NOT NULL DEFAULT TRUE,
  created_at_products TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at_products TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_products_catalog (active_products, category_products, price_products),
  INDEX idx_products_popular (active_products, sold_count_products)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS orders (
  id_orders BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id_orders BIGINT UNSIGNED NOT NULL,
  status_orders ENUM('cart', 'pending', 'paid', 'fulfilled', 'cancelled') NOT NULL DEFAULT 'pending',
  total_orders BIGINT UNSIGNED NOT NULL DEFAULT 0,
  shipping_name_orders VARCHAR(120) NOT NULL DEFAULT '',
  shipping_phone_orders VARCHAR(30) NOT NULL DEFAULT '',
  shipping_department_orders VARCHAR(100) NOT NULL DEFAULT '',
  shipping_city_orders VARCHAR(100) NOT NULL DEFAULT '',
  shipping_address_orders VARCHAR(240) NOT NULL DEFAULT '',
  shipping_notes_orders VARCHAR(500) NULL,
  created_at_orders TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at_orders TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_orders_user FOREIGN KEY (user_id_orders) REFERENCES users(id_user) ON DELETE RESTRICT,
  INDEX idx_orders_user_status_date (user_id_orders, status_orders, created_at_orders)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS order_items (
  id_order_items BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  order_id_order_items BIGINT UNSIGNED NOT NULL,
  product_id_order_items BIGINT UNSIGNED NOT NULL,
  product_name_order_items VARCHAR(180) NOT NULL,
  unit_price_order_items BIGINT UNSIGNED NOT NULL,
  quantity_order_items SMALLINT UNSIGNED NOT NULL,
  CONSTRAINT fk_order_items_order FOREIGN KEY (order_id_order_items) REFERENCES orders(id_orders) ON DELETE CASCADE,
  CONSTRAINT fk_order_items_product FOREIGN KEY (product_id_order_items) REFERENCES products(id_product) ON DELETE RESTRICT,
  CONSTRAINT chk_order_items_quantity CHECK (quantity_order_items > 0),
  UNIQUE KEY uq_order_items_order_product (order_id_order_items, product_id_order_items),
  INDEX idx_order_items_order (order_id_order_items),
  INDEX idx_order_items_product_order (product_id_order_items, order_id_order_items)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS invoices (
  id_invoices BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  order_id_invoices BIGINT UNSIGNED NOT NULL UNIQUE,
  invoice_number_invoices VARCHAR(32) NOT NULL UNIQUE,
  subtotal_invoices BIGINT UNSIGNED NOT NULL,
  tax_rate_invoices DECIMAL(5,2) NOT NULL,
  tax_amount_invoices BIGINT UNSIGNED NOT NULL,
  total_invoices BIGINT UNSIGNED NOT NULL,
  payment_method_invoices ENUM('cash') NOT NULL,
  payment_point_invoices ENUM('efecty', 'baloto', 'superpagos', 'tienda') NOT NULL,
  payment_status_invoices ENUM('pending', 'paid', 'failed', 'refunded') NOT NULL DEFAULT 'pending',
  billing_name_invoices VARCHAR(120) NOT NULL,
  billing_email_invoices VARCHAR(190) NOT NULL,
  issued_at_invoices TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_invoices_order FOREIGN KEY (order_id_invoices) REFERENCES orders(id_orders) ON DELETE RESTRICT,
  CONSTRAINT chk_invoices_total CHECK (subtotal_invoices + tax_amount_invoices = total_invoices),
  INDEX idx_invoices_issued (issued_at_invoices)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS service_appointments (
  id_service_appointments BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id_service_appointments BIGINT UNSIGNED NULL,
  customer_name_service_appointments VARCHAR(120) NOT NULL,
  phone_service_appointments VARCHAR(15) NOT NULL,
  bike_service_appointments VARCHAR(120) NOT NULL,
  service_name_service_appointments VARCHAR(120) NOT NULL,
  service_type_service_appointments VARCHAR(80) NULL,
  scheduled_at_service_appointments DATETIME NOT NULL,
  status_service_appointments ENUM('pending', 'in_progress', 'completed', 'cancelled') NOT NULL DEFAULT 'pending',
  observations_service_appointments VARCHAR(500) NOT NULL DEFAULT '',
  created_at_service_appointments TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at_service_appointments TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_service_appointments_user FOREIGN KEY (user_id_service_appointments) REFERENCES users(id_user) ON DELETE RESTRICT,
  INDEX idx_service_appointments_user_schedule (user_id_service_appointments, scheduled_at_service_appointments),
  INDEX idx_service_appointments_schedule (scheduled_at_service_appointments, status_service_appointments),
  INDEX idx_service_appointments_status (status_service_appointments, scheduled_at_service_appointments)
) ENGINE=InnoDB;
