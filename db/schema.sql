-- ─── Drop existing tables ─────────────────────────────────────────────────────
DROP TABLE IF EXISTS wastage_log CASCADE;
DROP TABLE IF EXISTS bag_inventory_log CASCADE;
DROP TABLE IF EXISTS order_items CASCADE;
DROP TABLE IF EXISTS orders CASCADE;
DROP TABLE IF EXISTS finished_goods CASCADE;
DROP TABLE IF EXISTS product_bag_capacity CASCADE;
DROP TABLE IF EXISTS product_formulas CASCADE;
DROP TABLE IF EXISTS products CASCADE;
DROP TABLE IF EXISTS packaging_inventory CASCADE;
DROP TABLE IF EXISTS raw_material_log CASCADE;
DROP TABLE IF EXISTS raw_materials CASCADE;

-- ─── Raw Materials ────────────────────────────────────────────────────────────
CREATE TABLE raw_materials (
  id SERIAL PRIMARY KEY,
  name VARCHAR(100) NOT NULL UNIQUE,
  unit VARCHAR(20) NOT NULL DEFAULT 'kg',
  current_stock DECIMAL(12,2) DEFAULT 0,
  min_stock_alert DECIMAL(12,2) DEFAULT 1000,
  created_at TIMESTAMP DEFAULT NOW()
);

-- ─── Products ─────────────────────────────────────────────────────────────────
CREATE TABLE products (
  id SERIAL PRIMARY KEY,
  name VARCHAR(100) NOT NULL UNIQUE,
  grade_group VARCHAR(50),
  created_at TIMESTAMP DEFAULT NOW()
);

-- ─── Product Formulas (BOM + Wastage per 1000kg finished goods) ───────────────
CREATE TABLE product_formulas (
  id SERIAL PRIMARY KEY,
  product_id INTEGER REFERENCES products(id),
  raw_material_id INTEGER REFERENCES raw_materials(id),
  bom_qty DECIMAL(12,2) NOT NULL,
  wastage_pct DECIMAL(6,4) NOT NULL,
  UNIQUE(product_id, raw_material_id)
);

-- ─── Packaging Inventory ──────────────────────────────────────────────────────
CREATE TABLE packaging_inventory (
  id SERIAL PRIMARY KEY,
  bag_type VARCHAR(50) NOT NULL UNIQUE,
  current_stock INTEGER DEFAULT 0,
  min_stock_alert INTEGER DEFAULT 100
);

-- ─── Bag Capacity per Product ─────────────────────────────────────────────────
CREATE TABLE product_bag_capacity (
  id SERIAL PRIMARY KEY,
  product_id INTEGER REFERENCES products(id),
  bag_type VARCHAR(50) NOT NULL,
  capacity_kg DECIMAL(10,2),
  UNIQUE(product_id, bag_type)
);

-- ─── Finished Goods ───────────────────────────────────────────────────────────
CREATE TABLE finished_goods (
  id SERIAL PRIMARY KEY,
  product_id INTEGER REFERENCES products(id) UNIQUE,
  quantity_kg DECIMAL(12,2) DEFAULT 0,
  updated_at TIMESTAMP DEFAULT NOW()
);

-- ─── Orders ───────────────────────────────────────────────────────────────────
CREATE TABLE orders (
  id SERIAL PRIMARY KEY,
  client_name VARCHAR(100) NOT NULL,
  status VARCHAR(30) DEFAULT 'order_received',
  notes TEXT,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE order_items (
  id SERIAL PRIMARY KEY,
  order_id INTEGER REFERENCES orders(id),
  product_id INTEGER REFERENCES products(id),
  quantity_kg DECIMAL(12,2) NOT NULL,
  bag_type VARCHAR(50),
  bags_required INTEGER
);

-- ─── Wastage Log ──────────────────────────────────────────────────────────────
CREATE TABLE wastage_log (
  id SERIAL PRIMARY KEY,
  order_id INTEGER REFERENCES orders(id),
  product_id INTEGER REFERENCES products(id),
  raw_material_id INTEGER REFERENCES raw_materials(id),
  production_qty_kg DECIMAL(12,2),
  wastage_pct DECIMAL(6,4),
  wastage_kg DECIMAL(12,2),
  created_at TIMESTAMP DEFAULT NOW()
);

-- ─── Raw Material Log ─────────────────────────────────────────────────────────
CREATE TABLE raw_material_log (
  id SERIAL PRIMARY KEY,
  raw_material_id INTEGER REFERENCES raw_materials(id),
  change_qty DECIMAL(12,2) NOT NULL,
  reason VARCHAR(200),
  created_at TIMESTAMP DEFAULT NOW()
);

-- ─── Bag Inventory Log ────────────────────────────────────────────────────────
CREATE TABLE bag_inventory_log (
  id SERIAL PRIMARY KEY,
  bag_type VARCHAR(50) NOT NULL,
  change_qty INTEGER NOT NULL,
  reason VARCHAR(200),
  created_at TIMESTAMP DEFAULT NOW()
);

-- ═════════════════════════════════════════════════════════════════════════════
-- SEED DATA
-- ═════════════════════════════════════════════════════════════════════════════

INSERT INTO raw_materials (name, unit, current_stock, min_stock_alert) VALUES
  ('Guar Splits', 'kg', 0, 5000),
  ('Raw Korma',   'kg', 0, 2000);

INSERT INTO packaging_inventory (bag_type, current_stock, min_stock_alert) VALUES
  ('paper_bag',     0, 500),
  ('jumbo_bag',     0, 50),
  ('container_bag', 0, 10);

INSERT INTO products (name, grade_group) VALUES
  ('SUNCOL-102',          'SUNCOL'),
  ('SUNCOL-203',          'SUNCOL'),
  ('SUNCOL-204',          'SUNCOL'),
  ('SUNCOL-204A',         'SUNCOL'),
  ('SUNCOL-204C',         'SUNCOL'),
  ('SUNCOL-205',          'SUNCOL'),
  ('SUNCOL-205PLUS',      'SUNCOL'),
  ('SUNCOL-205B',         'SUNCOL'),
  ('SUNCOL-205D',         'SUNCOL'),
  ('SUNCOL-205G',         'SUNCOL'),
  ('SUNCOL-205N',         'SUNCOL'),
  ('SUNCOL-205P',         'SUNCOL'),
  ('SUNCOL-206',          'SUNCOL'),
  ('SUNCOL-207',          'SUNCOL'),
  ('SUNCOL LSG 500',      'SUNCOL'),
  ('SUNCOL LSG 6000',     'SUNCOL'),
  ('SUNCOL- ULV 50',      'SUNCOL'),
  ('SUNCOL ULV-10',       'SUNCOL'),
  ('SUNCOL-401C',         'SUNCOL'),
  ('SUNCOL-603',          'SUNCOL'),
  ('SUNCOL-DP 100',       'SUNCOL'),
  ('SUNCOL-DP 700',       'SUNCOL'),
  ('SUNCOL-20FD',         'SUNCOL'),
  ('SUNCOL-301',          'SXL'),
  ('SXL-20',              'SXL'),
  ('SXL-30',              'SXL'),
  ('SXL-40',              'SXL'),
  ('SUNCOS PG SUPER',     'SUNCOS'),
  ('SUNCOS CG 3015/3515', 'SUNCOS'),
  ('SUNCOS CG 520',       'SUNCOS'),
  ('SUNFEED-KCB-56%',     'SUNFEED'),
  ('SUNFEED-KCB-55%',     'SUNFEED'),
  ('SUNFEED PRO',         'SUNFEED'),
  ('SUNTECH-FH 3540',     'SUNTECH'),
  ('SUNTECH-FH 4045',     'SUNTECH'),
  ('GUAR SPLIT GRADE II', 'SPLITS');

-- Guar Splits formulas
INSERT INTO product_formulas (product_id, raw_material_id, bom_qty, wastage_pct)
SELECT p.id, r.id, v.bom, v.waste FROM products p
JOIN (VALUES
  ('SUNCOL-102',1000,0.02),('SUNCOL-203',1000,0.02),('SUNCOL-204',1000,0.02),
  ('SUNCOL-204A',1000,0.02),('SUNCOL-204C',1000,0.02),('SUNCOL-205',1000,0.02),
  ('SUNCOL-205PLUS',1000,0.02),('SUNCOL-205B',1000,0.02),('SUNCOL-205D',1000,0.02),
  ('SUNCOL-205G',1000,0.02),('SUNCOL-205N',1000,0.02),('SUNCOL-205P',1000,0.02),
  ('SUNCOL-206',1000,0.03),('SUNCOL-207',1000,0.02),('SUNCOL LSG 500',1000,0.02),
  ('SUNCOL LSG 6000',1000,0.02),('SUNCOL- ULV 50',1000,0.03),('SUNCOL ULV-10',1000,0.03),
  ('SUNCOL-401C',1000,0.02),('SUNCOL-603',1000,0.02),('SUNCOL-DP 100',1000,0.03),
  ('SUNCOL-DP 700',1000,0.03),('SUNCOL-20FD',1000,0.02),('SUNCOL-301',1000,0.15),
  ('SXL-20',1000,0.15),('SXL-30',1000,0.15),('SXL-40',1000,0.15),
  ('SUNCOS PG SUPER',1000,0.10),('SUNCOS CG 3015/3515',1000,0.10),('SUNCOS CG 520',1000,0.10),
  ('SUNTECH-FH 3540',1000,0.08),('SUNTECH-FH 4045',1000,0.10),('GUAR SPLIT GRADE II',1000,0.10)
) AS v(pname,bom,waste) ON p.name=v.pname
JOIN raw_materials r ON r.name='Guar Splits'
ON CONFLICT (product_id,raw_material_id) DO NOTHING;

-- Raw Korma formulas
INSERT INTO product_formulas (product_id, raw_material_id, bom_qty, wastage_pct)
SELECT p.id, r.id, v.bom, v.waste FROM products p
JOIN (VALUES
  ('SUNFEED-KCB-56%',1000,0.25),
  ('SUNFEED-KCB-55%',1000,0.25),
  ('SUNFEED PRO',1000,0.40)
) AS v(pname,bom,waste) ON p.name=v.pname
JOIN raw_materials r ON r.name='Raw Korma'
ON CONFLICT (product_id,raw_material_id) DO NOTHING;

-- Bag capacities - Guar Splits products (paper=25kg, jumbo=900kg)
INSERT INTO product_bag_capacity (product_id, bag_type, capacity_kg)
SELECT p.id, v.bag, v.cap FROM products p
JOIN (VALUES
  ('SUNCOL-102','paper_bag',25),('SUNCOL-102','jumbo_bag',900),
  ('SUNCOL-203','paper_bag',25),('SUNCOL-203','jumbo_bag',900),
  ('SUNCOL-204','paper_bag',25),('SUNCOL-204','jumbo_bag',900),
  ('SUNCOL-204A','paper_bag',25),('SUNCOL-204A','jumbo_bag',900),
  ('SUNCOL-204C','paper_bag',25),('SUNCOL-204C','jumbo_bag',900),
  ('SUNCOL-205','paper_bag',25),('SUNCOL-205','jumbo_bag',900),
  ('SUNCOL-205PLUS','paper_bag',25),('SUNCOL-205PLUS','jumbo_bag',900),
  ('SUNCOL-205B','paper_bag',25),('SUNCOL-205B','jumbo_bag',900),
  ('SUNCOL-205D','paper_bag',25),('SUNCOL-205D','jumbo_bag',900),
  ('SUNCOL-205G','paper_bag',25),('SUNCOL-205G','jumbo_bag',900),
  ('SUNCOL-205N','paper_bag',25),('SUNCOL-205N','jumbo_bag',900),
  ('SUNCOL-205P','paper_bag',25),('SUNCOL-205P','jumbo_bag',900),
  ('SUNCOL-206','paper_bag',25),('SUNCOL-206','jumbo_bag',900),
  ('SUNCOL-207','paper_bag',25),('SUNCOL-207','jumbo_bag',900),
  ('SUNCOL LSG 500','paper_bag',25),('SUNCOL LSG 500','jumbo_bag',900),
  ('SUNCOL LSG 6000','paper_bag',25),('SUNCOL LSG 6000','jumbo_bag',900),
  ('SUNCOL- ULV 50','paper_bag',25),('SUNCOL- ULV 50','jumbo_bag',900),
  ('SUNCOL ULV-10','paper_bag',25),('SUNCOL ULV-10','jumbo_bag',900),
  ('SUNCOL-401C','paper_bag',25),('SUNCOL-401C','jumbo_bag',900),
  ('SUNCOL-603','paper_bag',25),('SUNCOL-603','jumbo_bag',900),
  ('SUNCOL-DP 100','paper_bag',25),('SUNCOL-DP 100','jumbo_bag',900),
  ('SUNCOL-DP 700','paper_bag',25),('SUNCOL-DP 700','jumbo_bag',900),
  ('SUNCOL-20FD','paper_bag',25),('SUNCOL-20FD','jumbo_bag',900),
  ('SUNCOL-301','paper_bag',25),('SUNCOL-301','jumbo_bag',900),
  ('SXL-20','paper_bag',25),('SXL-20','jumbo_bag',900),
  ('SXL-30','paper_bag',25),('SXL-30','jumbo_bag',900),
  ('SXL-40','paper_bag',25),('SXL-40','jumbo_bag',900),
  ('SUNCOS PG SUPER','paper_bag',25),('SUNCOS PG SUPER','jumbo_bag',900),
  ('SUNCOS CG 3015/3515','paper_bag',25),('SUNCOS CG 3015/3515','jumbo_bag',900),
  ('SUNCOS CG 520','paper_bag',25),('SUNCOS CG 520','jumbo_bag',900),
  ('SUNTECH-FH 3540','paper_bag',25),('SUNTECH-FH 3540','jumbo_bag',907),
  ('SUNTECH-FH 4045','paper_bag',25),('SUNTECH-FH 4045','jumbo_bag',907)
) AS v(pname,bag,cap) ON p.name=v.pname
ON CONFLICT (product_id,bag_type) DO NOTHING;

-- Bag capacities - Korma + Splits products
INSERT INTO product_bag_capacity (product_id, bag_type, capacity_kg)
SELECT p.id, v.bag, v.cap FROM products p
JOIN (VALUES
  ('SUNFEED-KCB-56%','jumbo_bag',900),('SUNFEED-KCB-56%','container_bag',22000),
  ('SUNFEED-KCB-55%','jumbo_bag',900),('SUNFEED-KCB-55%','container_bag',22000),
  ('SUNFEED PRO','paper_bag',25),('SUNFEED PRO','jumbo_bag',900),('SUNFEED PRO','container_bag',20000),
  ('GUAR SPLIT GRADE II','jumbo_bag',900),('GUAR SPLIT GRADE II','container_bag',20000)
) AS v(pname,bag,cap) ON p.name=v.pname
ON CONFLICT (product_id,bag_type) DO NOTHING;

INSERT INTO finished_goods (product_id, quantity_kg)
SELECT id, 0 FROM products
ON CONFLICT (product_id) DO NOTHING;

-- ─── Auth Tables ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  username VARCHAR(50) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  role VARCHAR(20) NOT NULL CHECK (role IN ('viewer', 'store_manager', 'production_manager')),
  full_name VARCHAR(100),
  is_active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMP DEFAULT NOW(),
  last_login TIMESTAMP
);

-- ─── Audit Log ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS audit_log (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  username VARCHAR(50),
  action VARCHAR(100) NOT NULL,
  details JSONB,
  ip_address VARCHAR(45),
  created_at TIMESTAMP DEFAULT NOW()
);
