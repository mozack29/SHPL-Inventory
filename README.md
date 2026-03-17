# InventoryAI — Production Inventory Management

A full-stack AI-powered inventory system with a chat interface and live dashboard.

---

## Features

- 📦 **Raw Material Tracking** — log procurement, track stock levels
- 🏭 **Product Formulas** — bill of materials per product
- 📋 **Order Processing** — AI checks feasibility, deducts materials, updates finished goods
- 📊 **Live Dashboard** — real-time view of all inventory + alerts
- 🤖 **Natural Language Agent** — type commands in plain English

---

## Setup

### 1. Install dependencies
```bash
npm install
```

### 2. Set up Postgres
```bash
# Create the database
psql -U postgres -c "CREATE DATABASE inventory_db;"

# Run schema + seed data
psql -U postgres -d inventory_db -f db/schema.sql
```

### 3. Configure environment
Create a `.env` file (or export these variables):
```bash
export ANTHROPIC_API_KEY=your_key_here
export DB_HOST=localhost
export DB_PORT=5432
export DB_NAME=inventory_db
export DB_USER=postgres
export DB_PASS=your_postgres_password   # leave empty if no password
```

### 4. Start the server
```bash
npm start
# or for development with auto-reload:
npm run dev
```

### 5. Open the app
Visit: **http://localhost:3000**

---

## Sample Chat Commands

| What you type | What happens |
|---|---|
| `We received 500kg of Steel today` | Adds 500kg to Steel stock |
| `Process order for ABC Corp: 5 Table Fans, 3 Metal Chairs` | Checks stock, deducts materials, creates finished goods |
| `Can we fulfill an order for 10 Window Frames?` | Checks feasibility without processing |
| `Show me current inventory` | Full report of all stocks |
| `Which materials are running low?` | Lists materials below threshold |
| `What's the formula for Table Fan?` | Shows bill of materials |
| `Show me recent orders` | Lists recent order history |

---

## Sample Data Included

**Raw Materials:** Steel, Aluminum, Plastic, Paint, Rubber, Glass, Copper Wire, Bolts, Screws, Foam

**Products & Formulas:**
- **Table Fan** — Steel 2kg, Copper Wire 5m, Plastic 0.5kg, Bolts 8, Screws 12, Paint 0.2L
- **Metal Chair** — Steel 5kg, Rubber 0.3kg, Bolts 16, Screws 20, Paint 0.5L
- **Storage Box** — Plastic 2kg, Screws 4
- **Window Frame** — Aluminum 3kg, Glass 2 units, Bolts 8, Rubber 0.2kg

---

## Project Structure

```
inventory-app/
├── server.js          # Express backend + AI agent
├── package.json
├── db/
│   └── schema.sql     # Tables + seed data
├── public/
│   └── index.html     # Full frontend (dashboard + chat)
└── README.md
```

---

## Extending the App

**Add a new product:**
```sql
INSERT INTO products (name, description) VALUES ('New Product', 'Description');
INSERT INTO product_formulas (product_id, raw_material_id, quantity_needed)
SELECT p.id, r.id, 3.0 FROM products p, raw_materials r
WHERE p.name = 'New Product' AND r.name = 'Steel';
```

**Add a new raw material:**
```sql
INSERT INTO raw_materials (name, unit, current_stock, min_stock_alert)
VALUES ('New Material', 'kg', 0, 10);
```
