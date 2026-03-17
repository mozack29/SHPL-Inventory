import "dotenv/config";
import express from "express";
import cors from "cors";
import pg from "pg";
import Anthropic from "@anthropic-ai/sdk";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { fileURLToPath } from "url";
import path from "path";

const JWT_SECRET = process.env.JWT_SECRET || "shpl-secret-change-in-production";

// ─── Role Permissions ─────────────────────────────────────────────────────────
const ROLE_PERMISSIONS = {
  viewer:             ["read"],
  store_manager:      ["read", "update_stock"],
  production_manager: ["read", "update_stock", "manage_orders"],
};

// ─── Auth Middleware ──────────────────────────────────────────────────────────
function authenticate(req, res, next) {
  const token = req.headers.authorization?.split(" ")[1];
  if (!token) return res.status(401).json({ error: "No token provided" });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired token" });
  }
}

function requirePermission(permission) {
  return (req, res, next) => {
    const perms = ROLE_PERMISSIONS[req.user?.role] || [];
    if (!perms.includes(permission)) {
      return res.status(403).json({ error: `Access denied. Your role (${req.user?.role}) cannot perform this action.` });
    }
    next();
  };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const pool = new pg.Pool({
  host: process.env.DB_HOST || "localhost",
  port: process.env.DB_PORT || 5432,
  database: process.env.DB_NAME || "inventory_db",
  user: process.env.DB_USER || "postgres",
  password: process.env.DB_PASS || "",
  ssl: process.env.DB_SSL === "true" ? { rejectUnauthorized: false } : false,
});
const db = (sql, params) => pool.query(sql, params);

// ─── Fuzzy Product Lookup ─────────────────────────────────────────────────────
// Matches product names ignoring spaces, dashes and case
// e.g. "SUNCOL-ULV50" matches "SUNCOL- ULV 50"
async function findProduct(name) {
  // First try exact case-insensitive match
  let res = await db("SELECT id, name FROM products WHERE LOWER(name) = LOWER($1)", [name]);
  if (res.rows.length) return res.rows[0];

  // Then try stripping all spaces and dashes
  res = await db(
    "SELECT id, name FROM products WHERE LOWER(REPLACE(REPLACE(name,' ',''),'-','')) = LOWER(REPLACE(REPLACE($1,' ',''),'-',''))",
    [name]
  );
  if (res.rows.length) return res.rows[0];

  // Finally try partial match (contains)
  res = await db(
    "SELECT id, name FROM products WHERE LOWER(name) LIKE LOWER($1) ORDER BY name LIMIT 1",
    [`%${name.replace(/\s+/g, '%')}%`]
  );
  if (res.rows.length) return res.rows[0];

  return null;
}

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ─── Tools ────────────────────────────────────────────────────────────────────
const tools = [
  {
    name: "add_raw_material_stock",
    description: "Log receipt of Guar Splits or Raw Korma into inventory.",
    input_schema: {
      type: "object",
      properties: {
        material_name: { type: "string", description: "Guar Splits or Raw Korma" },
        quantity_kg: { type: "number", description: "Quantity in kg" },
        reason: { type: "string" },
      },
      required: ["material_name", "quantity_kg"],
    },
  },
  {
    name: "add_bag_stock",
    description: "Add packaging bags to inventory. Bag types: paper_bag, jumbo_bag, container_bag.",
    input_schema: {
      type: "object",
      properties: {
        bag_type: { type: "string", enum: ["paper_bag", "jumbo_bag", "container_bag"] },
        quantity: { type: "number", description: "Number of bags received" },
      },
      required: ["bag_type", "quantity"],
    },
  },
  {
    name: "get_inventory_report",
    description: "Get current stock of raw materials, finished goods, and packaging bags.",
    input_schema: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["all", "raw_materials", "finished_goods", "bags"] },
      },
      required: ["type"],
    },
  },
  {
    name: "create_order",
    description: "Create a new client order with status 'order_received'. Lists products and quantities.",
    input_schema: {
      type: "object",
      properties: {
        client_name: { type: "string" },
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              product_name: { type: "string" },
              quantity_kg: { type: "number" },
              bag_type: { type: "string", enum: ["paper_bag", "jumbo_bag", "container_bag"] },
            },
            required: ["product_name", "quantity_kg", "bag_type"],
          },
        },
      },
      required: ["client_name", "items"],
    },
  },
  {
    name: "update_order_status",
    description: "Update order status. Flow: order_received → in_production → order_ready → dispatched. When moving to in_production, raw materials are deducted and wastage is logged. When moving to order_ready, bags are deducted.",
    input_schema: {
      type: "object",
      properties: {
        order_id: { type: "number" },
        new_status: { type: "string", enum: ["in_production", "order_ready", "dispatched"] },
      },
      required: ["order_id", "new_status"],
    },
  },
  {
    name: "check_feasibility",
    description: "Check if an order can be fulfilled — verifies raw material stock (including wastage) and bag availability.",
    input_schema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              product_name: { type: "string" },
              quantity_kg: { type: "number" },
              bag_type: { type: "string", enum: ["paper_bag", "jumbo_bag", "container_bag"] },
            },
            required: ["product_name", "quantity_kg", "bag_type"],
          },
        },
      },
      required: ["items"],
    },
  },
  {
    name: "check_order_feasibility",
    description: "Check if an EXISTING order (by order ID) can be fulfilled. Use this when user asks to check feasibility of an existing order — it reads quantities directly from DB so there is no calculation error.",
    input_schema: {
      type: "object",
      properties: {
        order_id: { type: "number", description: "The existing order ID to check" },
      },
      required: ["order_id"],
    },
  },
  {
    name: "get_orders",
    description: "Get orders filtered by status or client name.",
    input_schema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["order_received", "in_production", "order_ready", "dispatched", "all"] },
        client_name: { type: "string" },
      },
    },
  },
  {
    name: "get_clients",
    description: "List all clients with order counts and last order date.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "get_client_orders",
    description: "Get full order history for a specific client.",
    input_schema: {
      type: "object",
      properties: { client_name: { type: "string" } },
      required: ["client_name"],
    },
  },
  {
    name: "get_product_formula",
    description: "Get BOM and wastage details for a product.",
    input_schema: {
      type: "object",
      properties: { product_name: { type: "string" } },
      required: ["product_name"],
    },
  },
  {
    name: "list_products",
    description: "List all products grouped by grade.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "get_wastage_report",
    description: "Get wastage log summary — how much raw material was wasted in production.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "update_formula",
    description: "Update the BOM quantity or wastage percentage for a product formula. Use when user wants to change a product's raw material requirement or wastage %.",
    input_schema: {
      type: "object",
      properties: {
        product_name:  { type: "string", description: "Name of the product to update" },
        wastage_pct:   { type: "number", description: "New wastage percentage as decimal e.g. 0.03 for 3%. Optional." },
        bom_qty:       { type: "number", description: "New BOM quantity per 1000kg finished goods. Optional." },
      },
      required: ["product_name"],
    },
  },
];

// ─── Tool Implementations ─────────────────────────────────────────────────────
async function executeTool(name, input) {
  switch (name) {

    case "add_raw_material_stock": {
      const mat = await db("SELECT id, current_stock FROM raw_materials WHERE LOWER(name) = LOWER($1)", [input.material_name]);
      if (!mat.rows.length) return { success: false, error: `Material "${input.material_name}" not found. Use "Guar Splits" or "Raw Korma".` };
      const { id, current_stock } = mat.rows[0];
      const newStock = parseFloat(current_stock) + input.quantity_kg;
      await db("UPDATE raw_materials SET current_stock = $1 WHERE id = $2", [newStock, id]);
      await db("INSERT INTO raw_material_log (raw_material_id, change_qty, reason) VALUES ($1,$2,$3)", [id, input.quantity_kg, input.reason || "procurement"]);
      return { success: true, material: input.material_name, added_kg: input.quantity_kg, new_total_kg: newStock };
    }

    case "add_bag_stock": {
      const res = await db("UPDATE packaging_inventory SET current_stock = current_stock + $1 WHERE bag_type = $2 RETURNING *", [input.quantity, input.bag_type]);
      await db("INSERT INTO bag_inventory_log (bag_type, change_qty, reason) VALUES ($1,$2,'procurement')", [input.bag_type, input.quantity]);
      return { success: true, bag_type: input.bag_type, added: input.quantity, new_total: res.rows[0].current_stock };
    }

    case "get_inventory_report": {
      const result = {};
      if (input.type === "all" || input.type === "raw_materials") {
        const raw = await db("SELECT name, unit, current_stock, min_stock_alert FROM raw_materials ORDER BY name");
        result.raw_materials = raw.rows.map(r => ({ ...r, low_stock: parseFloat(r.current_stock) <= parseFloat(r.min_stock_alert) }));
      }
      if (input.type === "all" || input.type === "finished_goods") {
        const fg = await db(`SELECT p.name, p.grade_group, fg.quantity_kg, fg.updated_at 
          FROM finished_goods fg JOIN products p ON p.id = fg.product_id ORDER BY p.grade_group, p.name`);
        result.finished_goods = fg.rows;
      }
      if (input.type === "all" || input.type === "bags") {
        const bags = await db("SELECT bag_type, current_stock, min_stock_alert FROM packaging_inventory ORDER BY bag_type");
        result.packaging = bags.rows.map(b => ({ ...b, low_stock: b.current_stock <= b.min_stock_alert }));
      }
      return { success: true, ...result };
    }

    case "create_order": {
      const order = await db("INSERT INTO orders (client_name, status) VALUES ($1,'order_received') RETURNING id", [input.client_name]);
      const orderId = order.rows[0].id;

      // Track what this order needs for warning check
      const materialNeeded = {};
      const bagNeeded = {};

      for (const item of input.items) {
        const prod = await findProduct(item.product_name);
        if (!prod) return { success: false, error: `Product "${item.product_name}" not found. Try a partial name.` };

        // Calculate bags required
        const bagCap = await db("SELECT capacity_kg FROM product_bag_capacity WHERE product_id=$1 AND bag_type=$2", [prod.id, item.bag_type]);
        const bagsRequired = bagCap.rows.length ? Math.ceil(item.quantity_kg / bagCap.rows[0].capacity_kg) : null;
        await db("INSERT INTO order_items (order_id, product_id, quantity_kg, bag_type, bags_required) VALUES ($1,$2,$3,$4,$5)",
          [orderId, prod.id, item.quantity_kg, item.bag_type, bagsRequired]);

        // Accumulate raw material needs (for warning check)
        const formula = await db(`SELECT r.id, r.name, r.current_stock, r.min_stock_alert, pf.bom_qty, pf.wastage_pct
          FROM product_formulas pf JOIN raw_materials r ON r.id = pf.raw_material_id
          WHERE pf.product_id = $1`, [prod.id]);
        for (const f of formula.rows) {
          const totalInput = (item.quantity_kg / 1000) * parseFloat(f.bom_qty) * (1 + parseFloat(f.wastage_pct));
          materialNeeded[f.id] = materialNeeded[f.id] || { name: f.name, available: parseFloat(f.current_stock), min_alert: parseFloat(f.min_stock_alert), required: 0 };
          materialNeeded[f.id].required += totalInput;
        }

        // Accumulate bag needs
        if (bagsRequired && item.bag_type) {
          bagNeeded[item.bag_type] = bagNeeded[item.bag_type] || 0;
          bagNeeded[item.bag_type] += bagsRequired;
        }
      }

      // ── Check for warnings ──────────────────────────────────────────────────
      const warnings = [];

      // Raw material warnings
      for (const m of Object.values(materialNeeded)) {
        const remaining = m.available - m.required;
        if (m.available < m.required) {
          warnings.push(`⚠️ Insufficient ${m.name}: need ${m.required.toFixed(0)}kg but only ${m.available.toFixed(0)}kg in stock. Procure ${(m.required - m.available).toFixed(0)}kg before moving to production.`);
        } else if (remaining <= m.min_alert) {
          warnings.push(`⚠️ Low stock alert: ${m.name} will drop to ${remaining.toFixed(0)}kg after production (minimum threshold: ${m.min_alert}kg). Consider procuring more.`);
        }
      }

      // Bag warnings
      for (const [bagType, needed] of Object.entries(bagNeeded)) {
        const stock = await db("SELECT current_stock, min_stock_alert FROM packaging_inventory WHERE bag_type=$1", [bagType]);
        const available = parseInt(stock.rows[0]?.current_stock || 0);
        const minAlert  = parseInt(stock.rows[0]?.min_stock_alert || 0);
        const remaining = available - needed;
        if (available < needed) {
          warnings.push(`⚠️ Insufficient ${bagType.replace(/_/g,' ')}s: need ${needed} but only ${available} in stock. Order ${needed - available} more before packing.`);
        } else if (remaining <= minAlert) {
          warnings.push(`⚠️ Low stock alert: ${bagType.replace(/_/g,' ')}s will drop to ${remaining} after packing (minimum threshold: ${minAlert}). Consider ordering more.`);
        }
      }

      return {
        success: true,
        order_id: orderId,
        status: "order_received",
        client: input.client_name,
        warnings: warnings.length ? warnings : null,
        warning_count: warnings.length,
      };
    }

    case "update_order_status": {
      const order = await db(`SELECT o.*, json_agg(json_build_object(
        'product_id', oi.product_id, 'product_name', p.name,
        'quantity_kg', oi.quantity_kg, 'bag_type', oi.bag_type, 'bags_required', oi.bags_required
      )) as items FROM orders o
      JOIN order_items oi ON oi.order_id = o.id
      JOIN products p ON p.id = oi.product_id
      WHERE o.id = $1 GROUP BY o.id`, [input.order_id]);

      if (!order.rows.length) return { success: false, error: `Order #${input.order_id} not found.` };
      const o = order.rows[0];
      const items = o.items;

      // Validate status transition
      const validTransitions = { order_received: "in_production", in_production: "order_ready", order_ready: "dispatched" };
      if (validTransitions[o.status] !== input.new_status) {
        return { success: false, error: `Cannot move from "${o.status}" to "${input.new_status}". Next valid status is "${validTransitions[o.status]}".` };
      }

      // Moving to in_production: deduct raw materials + log wastage
      if (input.new_status === "in_production") {
        for (const item of items) {
          const qtyKg = parseFloat(item.quantity_kg);
          const formula = await db(`SELECT r.id, r.name, r.current_stock, pf.bom_qty, pf.wastage_pct
            FROM product_formulas pf JOIN raw_materials r ON r.id = pf.raw_material_id
            WHERE pf.product_id = $1`, [item.product_id]);

          for (const f of formula.rows) {
            const bomQty     = parseFloat(f.bom_qty);
            const wastePct   = parseFloat(f.wastage_pct);
            const totalInput = (qtyKg / 1000) * bomQty * (1 + wastePct);
            const wastageKg  = (qtyKg / 1000) * bomQty * wastePct;
            const inStock    = parseFloat(f.current_stock);
            if (inStock < totalInput) {
              return { success: false, error: `Insufficient ${f.name}: need ${totalInput.toFixed(2)}kg, have ${inStock.toFixed(2)}kg for ${item.product_name}.` };
            }
            await db("UPDATE raw_materials SET current_stock = current_stock - $1 WHERE id = $2", [totalInput, f.id]);
            await db("INSERT INTO raw_material_log (raw_material_id, change_qty, reason) VALUES ($1,$2,$3)",
              [f.id, -totalInput, `Production Order #${input.order_id} - ${item.product_name}`]);
            await db("INSERT INTO wastage_log (order_id, product_id, raw_material_id, production_qty_kg, wastage_pct, wastage_kg) VALUES ($1,$2,$3,$4,$5,$6)",
              [input.order_id, item.product_id, f.id, qtyKg, wastePct, wastageKg]);
          }
          // Add to finished goods
          await db("UPDATE finished_goods SET quantity_kg = quantity_kg + $1, updated_at = NOW() WHERE product_id = $2",
            [qtyKg, item.product_id]);
        }
      }

      // Moving to order_ready: deduct bags
      if (input.new_status === "order_ready") {
        for (const item of items) {
          if (!item.bags_required) continue;
          const qtyKg = parseFloat(item.quantity_kg);
          const bagsRequired = parseInt(item.bags_required);
          const bag = await db("SELECT current_stock FROM packaging_inventory WHERE bag_type = $1", [item.bag_type]);
          if (parseInt(bag.rows[0].current_stock) < bagsRequired) {
            return { success: false, error: `Insufficient ${item.bag_type}s: need ${bagsRequired}, have ${bag.rows[0].current_stock} for ${item.product_name}.` };
          }
          await db("UPDATE packaging_inventory SET current_stock = current_stock - $1 WHERE bag_type = $2", [bagsRequired, item.bag_type]);
          await db("INSERT INTO bag_inventory_log (bag_type, change_qty, reason) VALUES ($1,$2,$3)",
            [item.bag_type, -bagsRequired, `Order #${input.order_id} packaging`]);
          // Deduct from finished goods
          await db("UPDATE finished_goods SET quantity_kg = quantity_kg - $1, updated_at = NOW() WHERE product_id = $2",
            [qtyKg, item.product_id]);
        }
      }

      await db("UPDATE orders SET status=$1, updated_at=NOW() WHERE id=$2", [input.new_status, input.order_id]);
      return { success: true, order_id: input.order_id, new_status: input.new_status };
    }

    case "check_order_feasibility": {
      // Load order items directly from DB — no AI parsing of quantities
      const orderRes = await db(`
        SELECT oi.product_id, p.name as product_name, oi.quantity_kg, oi.bag_type, oi.bags_required
        FROM order_items oi JOIN products p ON p.id = oi.product_id
        WHERE oi.order_id = $1`, [input.order_id]);

      if (!orderRes.rows.length) return { success: false, error: `Order #${input.order_id} not found.` };

      const materialNeeded = {};
      const bagNeeded = {};

      for (const item of orderRes.rows) {
        const formula = await db(`SELECT r.id, r.name, r.current_stock, pf.bom_qty, pf.wastage_pct
          FROM product_formulas pf JOIN raw_materials r ON r.id = pf.raw_material_id
          WHERE pf.product_id = $1`, [item.product_id]);

        for (const f of formula.rows) {
          const totalInput = (item.quantity_kg / 1000) * f.bom_qty * (1 + parseFloat(f.wastage_pct));
          const wastageKg  = (item.quantity_kg / 1000) * f.bom_qty * parseFloat(f.wastage_pct);
          materialNeeded[f.id] = materialNeeded[f.id] || { name: f.name, available: parseFloat(f.current_stock), required: 0, wastage_kg: 0 };
          materialNeeded[f.id].required   += totalInput;
          materialNeeded[f.id].wastage_kg += wastageKg;
        }

        if (item.bag_type && item.bags_required) {
          bagNeeded[item.bag_type] = bagNeeded[item.bag_type] || 0;
          bagNeeded[item.bag_type] += item.bags_required;
        }
      }

      const matChecks = Object.values(materialNeeded).map(m => ({
        material: m.name,
        required_kg: parseFloat(m.required.toFixed(2)),
        wastage_kg: parseFloat(m.wastage_kg.toFixed(2)),
        available_kg: m.available,
        ok: m.available >= m.required,
        shortfall_kg: parseFloat(Math.max(0, m.required - m.available).toFixed(2)),
      }));

      const bagChecks = [];
      for (const [bt, needed] of Object.entries(bagNeeded)) {
        const stock = await db("SELECT current_stock FROM packaging_inventory WHERE bag_type=$1", [bt]);
        const available = parseInt(stock.rows[0]?.current_stock || 0);
        bagChecks.push({ bag_type: bt, required: needed, available, ok: available >= needed, shortfall: Math.max(0, needed - available) });
      }

      const feasible = matChecks.every(m => m.ok) && bagChecks.every(b => b.ok);
      return {
        success: true,
        order_id: input.order_id,
        feasible,
        items: orderRes.rows.map(i => ({ product: i.product_name, quantity_kg: i.quantity_kg, bag_type: i.bag_type })),
        material_checks: matChecks,
        bag_checks: bagChecks,
      };
    }

    case "check_feasibility": {
      const materialNeeded = {};
      const bagNeeded = {};
      for (const item of input.items) {
        const prod = await findProduct(item.product_name);
        if (!prod) return { success: false, error: `Product "${item.product_name}" not found. Try a partial name.` };
        const formula = await db(`SELECT r.id, r.name, r.current_stock, pf.bom_qty, pf.wastage_pct
          FROM product_formulas pf JOIN raw_materials r ON r.id = pf.raw_material_id WHERE pf.product_id=$1`, [prod.id]);
        for (const f of formula.rows) {
          const totalInput = (item.quantity_kg / 1000) * f.bom_qty * (1 + f.wastage_pct);
          materialNeeded[f.id] = materialNeeded[f.id] || { name: f.name, available: parseFloat(f.current_stock), required: 0 };
          materialNeeded[f.id].required += totalInput;
        }
        const bagCap = await db("SELECT capacity_kg FROM product_bag_capacity WHERE product_id=$1 AND bag_type=$2", [prod.id, item.bag_type]);
        if (bagCap.rows.length) {
          const bagsNeeded = Math.ceil(item.quantity_kg / bagCap.rows[0].capacity_kg);
          bagNeeded[item.bag_type] = bagNeeded[item.bag_type] || 0;
          bagNeeded[item.bag_type] += bagsNeeded;
        }
      }
      const matChecks = Object.values(materialNeeded).map(m => ({ ...m, ok: m.available >= m.required, shortfall: Math.max(0, m.required - m.available) }));
      const bagChecks = [];
      for (const [bt, needed] of Object.entries(bagNeeded)) {
        const stock = await db("SELECT current_stock FROM packaging_inventory WHERE bag_type=$1", [bt]);
        const available = stock.rows[0]?.current_stock || 0;
        bagChecks.push({ bag_type: bt, required: needed, available, ok: available >= needed });
      }
      const feasible = matChecks.every(m => m.ok) && bagChecks.every(b => b.ok);
      return { success: true, feasible, material_checks: matChecks, bag_checks: bagChecks };
    }

    case "get_orders": {
      let where = "WHERE 1=1";
      const params = [];
      if (input.status && input.status !== "all") { params.push(input.status); where += ` AND o.status=$${params.length}`; }
      if (input.client_name) { params.push(input.client_name); where += ` AND LOWER(o.client_name)=LOWER($${params.length})`; }
      const res = await db(`SELECT o.id, o.client_name, o.status, o.created_at, o.updated_at,
        json_agg(json_build_object('product', p.name, 'quantity_kg', oi.quantity_kg, 'bag_type', oi.bag_type, 'bags_required', oi.bags_required)) as items
        FROM orders o JOIN order_items oi ON oi.order_id=o.id JOIN products p ON p.id=oi.product_id
        ${where} GROUP BY o.id ORDER BY o.created_at DESC`, params);
      return { success: true, orders: res.rows };
    }

    case "get_clients": {
      const res = await db(`SELECT o.client_name, COUNT(o.id) as total_orders,
        SUM(CASE WHEN o.status='dispatched' THEN 1 ELSE 0 END) as dispatched,
        MAX(o.created_at) as last_order_date
        FROM orders o GROUP BY o.client_name ORDER BY last_order_date DESC`);
      return { success: true, clients: res.rows };
    }

    case "get_client_orders": {
      const res = await db(`SELECT o.id, o.status, o.created_at,
        json_agg(json_build_object('product', p.name, 'quantity_kg', oi.quantity_kg, 'bag_type', oi.bag_type)) as items
        FROM orders o JOIN order_items oi ON oi.order_id=o.id JOIN products p ON p.id=oi.product_id
        WHERE LOWER(o.client_name)=LOWER($1) GROUP BY o.id ORDER BY o.created_at DESC`, [input.client_name]);
      if (!res.rows.length) return { success: false, message: `No orders found for "${input.client_name}"` };
      return { success: true, client: input.client_name, total: res.rows.length, orders: res.rows };
    }

    case "get_product_formula": {
      const prod = await findProduct(input.product_name);
      if (!prod) return { success: false, error: `Product "${input.product_name}" not found. Try a partial name.` };
      const formula = await db(`SELECT r.name as raw_material, pf.bom_qty, pf.wastage_pct,
        ROUND(pf.bom_qty * pf.wastage_pct, 2) as wastage_kg_per_1000,
        ROUND(pf.bom_qty * (1 + pf.wastage_pct), 2) as total_input_per_1000
        FROM product_formulas pf JOIN raw_materials r ON r.id=pf.raw_material_id WHERE pf.product_id=$1`, [prod.id]);
      const bags = await db("SELECT bag_type, capacity_kg FROM product_bag_capacity WHERE product_id=$1 ORDER BY bag_type", [prod.id]);
      return { success: true, product: prod.name, formula: formula.rows, bag_capacities: bags.rows };
    }

    case "list_products": {
      const res = await db("SELECT name, grade_group FROM products ORDER BY grade_group, name");
      const grouped = {};
      res.rows.forEach(p => { grouped[p.grade_group] = grouped[p.grade_group] || []; grouped[p.grade_group].push(p.name); });
      return { success: true, products_by_group: grouped, total: res.rows.length };
    }

    case "get_wastage_report": {
      const res = await db(`SELECT r.name as raw_material, 
        ROUND(SUM(wl.wastage_kg)::numeric, 2) as total_wastage_kg,
        COUNT(DISTINCT wl.order_id) as production_runs
        FROM wastage_log wl JOIN raw_materials r ON r.id=wl.raw_material_id
        GROUP BY r.name ORDER BY total_wastage_kg DESC`);
      return { success: true, wastage_summary: res.rows };
    }

    case "update_formula": {
      const prod = await findProduct(input.product_name);
      if (!prod) return { success: false, error: `Product "${input.product_name}" not found.` };

      // Get current formula
      const current = await db(`SELECT pf.id, r.name as raw_material, pf.bom_qty, pf.wastage_pct
        FROM product_formulas pf JOIN raw_materials r ON r.id = pf.raw_material_id
        WHERE pf.product_id = $1`, [prod.id]);

      if (!current.rows.length) return { success: false, error: `No formula found for "${prod.name}".` };

      const updates = [];
      const params  = [];
      if (input.wastage_pct !== undefined) { params.push(input.wastage_pct); updates.push(`wastage_pct = $${params.length}`); }
      if (input.bom_qty     !== undefined) { params.push(input.bom_qty);     updates.push(`bom_qty = $${params.length}`); }

      if (!updates.length) return { success: false, error: "Please provide wastage_pct or bom_qty to update." };

      params.push(prod.id);
      await db(`UPDATE product_formulas SET ${updates.join(', ')} WHERE product_id = $${params.length}`, params);

      // Return updated values
      const updated = await db(`SELECT r.name as raw_material, pf.bom_qty, pf.wastage_pct,
        ROUND(pf.bom_qty * (1 + pf.wastage_pct), 2) as total_input_per_1000
        FROM product_formulas pf JOIN raw_materials r ON r.id = pf.raw_material_id
        WHERE pf.product_id = $1`, [prod.id]);

      return {
        success: true,
        product: prod.name,
        previous: current.rows,
        updated: updated.rows,
        message: `Formula updated for ${prod.name}`,
      };
    }

    default:
      return { error: `Unknown tool: ${name}` };
  }
}

// ─── Anthropic API call with retry on 429 ────────────────────────────────────
async function callAnthropicWithRetry(params, maxRetries = 3) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await anthropic.messages.create(params);
    } catch (err) {
      const status = err?.status || err?.error?.status;
      const isRateLimit = status === 429 || err?.message?.includes("rate_limit") || err?.message?.includes("Too Many Requests");
      const isOverload  = status === 529 || err?.message?.includes("overloaded");

      if ((isRateLimit || isOverload) && attempt < maxRetries) {
        // Extract retry-after from error if available, else exponential backoff
        const retryAfter = err?.headers?.["retry-after"] || err?.error?.error?.retry_after;
        const waitMs = retryAfter
          ? parseFloat(retryAfter) * 1000
          : Math.min(1000 * Math.pow(2, attempt), 30000); // 1s, 2s, 4s... max 30s

        console.warn(`⚠️  API rate limit hit (attempt ${attempt + 1}/${maxRetries + 1}). Retrying in ${(waitMs/1000).toFixed(1)}s...`);
        await new Promise(r => setTimeout(r, waitMs));
        continue;
      }
      throw err; // non-rate-limit error or max retries exceeded
    }
  }
}

// ─── Chat Route ───────────────────────────────────────────────────────────────
app.post("/api/chat", authenticate, async (req, res) => {
  const { messages } = req.body;
  const { role, username, full_name } = req.user;
  const perms = ROLE_PERMISSIONS[role] || [];

  const canUpdateStock  = perms.includes("update_stock");
  const canManageOrders = perms.includes("manage_orders");

  const systemPrompt = `You are an inventory management assistant for Sunita Hydrocolloids Pvt. Ltd. (SHPL).

Current user: ${full_name} (${username}), Role: ${role}
Permissions: ${perms.join(", ")}

Raw Materials: Guar Splits, Raw Korma
Products: 36 SUNCOL/SXL/SUNCOS/SUNFEED/SUNTECH grades
Packaging: paper_bag (25kg fixed), jumbo_bag (variable), container_bag (variable)

Order lifecycle: order_received → in_production → order_ready → dispatched

PERMISSION RULES — STRICTLY ENFORCE:
${!canUpdateStock  ? "- This user CANNOT update inventory or add stock. Politely refuse if they try." : "- This user CAN update raw material and bag stock."}
${!canManageOrders ? "- This user CANNOT create or update orders. Politely refuse if they try." : "- This user CAN create orders and update order status."}

IMPORTANT:
- All quantities in KG
- BOM is per 1000kg finished goods. Formula: total_input = (qty_kg / 1000) * bom_qty * (1 + wastage_pct)
- Example: 1000kg SUNCOL-102 needs (1000/1000) * 1000 * 1.02 = 1020kg Guar Splits
- NEVER calculate BOM manually — always use check_feasibility or update_order_status tools
- When reporting feasibility results, show EXACTLY what the tool returns — do not recalculate
- You CAN update product formulas using the update_formula tool when asked
- When create_order returns warnings, ALWAYS show them clearly to the user after confirming the order was placed
- Format warnings prominently so the user notices them
- Always use tools for live data`;

  try {
    let msgs = [...messages];
    while (true) {
      const response = await callAnthropicWithRetry({
        model: "claude-haiku-4-5-20251001",
        max_tokens: 2048,
        system: systemPrompt,
        tools,
        messages: msgs,
      });
      msgs.push({ role: "assistant", content: response.content });
      if (response.stop_reason !== "tool_use") {
        const text = response.content.filter(b => b.type === "text").map(b => b.text).join("\n");
        return res.json({ reply: text, messages: msgs });
      }
      const toolResults = [];
      for (const block of response.content) {
        if (block.type === "tool_use") {
          const result = await executeTool(block.name, block.input);
          const writeTools = ["add_raw_material_stock","add_bag_stock","create_order","update_order_status","update_formula"];
          if (writeTools.includes(block.name)) {
            await db("INSERT INTO audit_log (user_id, username, action, details, ip_address) VALUES ($1,$2,$3,$4,$5)",
              [req.user.id, req.user.username, block.name, JSON.stringify({input: block.input, result}), req.ip]);
          }
          toolResults.push({ type: "tool_result", tool_use_id: block.id, content: JSON.stringify(result) });
        }
      }
      msgs.push({ role: "user", content: toolResults });
    }
  } catch (err) {
    console.error("❌ Chat route error:", err?.message || err);

    const status = err?.status || err?.error?.status;
    if (status === 429) {
      return res.status(429).json({
        error: "rate_limit",
        reply: "⚠️ The AI service is temporarily rate limited. Please wait a moment and try again.",
      });
    }
    if (status === 401 || status === 403) {
      return res.status(401).json({
        error: "auth_error",
        reply: "⚠️ Invalid API key. Please check your ANTHROPIC_API_KEY.",
      });
    }
    return res.status(500).json({
      error: "server_error",
      reply: "⚠️ Something went wrong on the server. Please try again.",
    });
  }
});

// ─── Login Route ──────────────────────────────────────────────────────────────
app.post("/api/auth/login", async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: "Username and password required" });

  const result = await db("SELECT * FROM users WHERE username = $1 AND is_active = TRUE", [username]);
  if (!result.rows.length) return res.status(401).json({ error: "Invalid username or password" });

  const user = result.rows[0];
  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) return res.status(401).json({ error: "Invalid username or password" });

  await db("UPDATE users SET last_login = NOW() WHERE id = $1", [user.id]);
  await db("INSERT INTO audit_log (user_id, username, action, ip_address) VALUES ($1,$2,'login',$3)",
    [user.id, user.username, req.ip]);

  const token = jwt.sign(
    { id: user.id, username: user.username, role: user.role, full_name: user.full_name },
    JWT_SECRET, { expiresIn: "8h" }
  );

  res.json({
    token,
    user: { id: user.id, username: user.username, role: user.role, full_name: user.full_name },
    permissions: ROLE_PERMISSIONS[user.role],
  });
});

// ─── Audit Log Route ──────────────────────────────────────────────────────────
app.get("/api/audit", authenticate, requirePermission("update_stock"), async (req, res) => {
  const result = await db(`SELECT al.*, u.full_name, u.role FROM audit_log al
    LEFT JOIN users u ON u.id = al.user_id
    ORDER BY al.created_at DESC LIMIT 100`);
  res.json({ logs: result.rows });
});

// ─── Formulas Report Route ────────────────────────────────────────────────────
app.get("/api/formulas", authenticate, async (req, res) => {
  const result = await db(`
    SELECT 
      p.name as product_name,
      p.grade_group,
      r.name as raw_material,
      pf.bom_qty,
      pf.wastage_pct,
      MAX(CASE WHEN pbc.bag_type = 'paper_bag'     THEN pbc.capacity_kg END) as paper_bag_kg,
      MAX(CASE WHEN pbc.bag_type = 'jumbo_bag'     THEN pbc.capacity_kg END) as jumbo_bag_kg,
      MAX(CASE WHEN pbc.bag_type = 'container_bag' THEN pbc.capacity_kg END) as container_bag_kg
    FROM product_formulas pf
    JOIN products p ON p.id = pf.product_id
    JOIN raw_materials r ON r.id = pf.raw_material_id
    LEFT JOIN product_bag_capacity pbc ON pbc.product_id = p.id
    GROUP BY p.name, p.grade_group, r.name, pf.bom_qty, pf.wastage_pct
    ORDER BY p.grade_group, p.name
  `);
  res.json({ formulas: result.rows });
});

// ─── Orders List Route ────────────────────────────────────────────────────────
app.get("/api/orders", authenticate, async (req, res) => {
  const { status } = req.query;
  let where = "WHERE 1=1";
  const params = [];
  if (status && status !== "all") {
    params.push(status);
    where += ` AND o.status = $${params.length}`;
  }
  const result = await db(`
    SELECT o.id, o.client_name, o.status, o.created_at, o.updated_at, o.notes,
      json_agg(json_build_object(
        'product', p.name,
        'quantity_kg', oi.quantity_kg,
        'bag_type', oi.bag_type,
        'bags_required', oi.bags_required
      ) ORDER BY p.name) as items
    FROM orders o
    JOIN order_items oi ON oi.order_id = o.id
    JOIN products p ON p.id = oi.product_id
    ${where}
    GROUP BY o.id
    ORDER BY o.created_at DESC
  `, params);
  res.json({ orders: result.rows });
});

// ─── Dashboard Route ──────────────────────────────────────────────────────────
app.get("/api/dashboard", authenticate, async (req, res) => {
  const [raw, fg, bags, ordersByStatus, lowStock, lowBags] = await Promise.all([
    db("SELECT name, unit, current_stock, min_stock_alert FROM raw_materials ORDER BY name"),
    db(`SELECT p.name, p.grade_group, fg.quantity_kg FROM finished_goods fg 
        JOIN products p ON p.id=fg.product_id ORDER BY p.grade_group, p.name`),
    db("SELECT bag_type, current_stock, min_stock_alert FROM packaging_inventory ORDER BY bag_type"),
    db(`SELECT status, COUNT(*) as count FROM orders GROUP BY status`),
    db(`SELECT name, unit, current_stock, min_stock_alert FROM raw_materials WHERE current_stock <= min_stock_alert`),
    db(`SELECT bag_type, current_stock, min_stock_alert FROM packaging_inventory WHERE current_stock <= min_stock_alert`),
  ]);

  const kanban = { order_received: [], in_production: [], order_ready: [], dispatched: [] };
  const recentOrders = await db(`SELECT o.id, o.client_name, o.status, o.created_at,
    json_agg(json_build_object('product', p.name, 'qty', oi.quantity_kg, 'bag', oi.bag_type)) as items
    FROM orders o JOIN order_items oi ON oi.order_id=o.id JOIN products p ON p.id=oi.product_id
    GROUP BY o.id ORDER BY o.created_at DESC LIMIT 50`);
  recentOrders.rows.forEach(o => { if (kanban[o.status] !== undefined) kanban[o.status].push(o); });

  res.json({
    raw_materials: raw.rows,
    finished_goods: fg.rows,
    packaging: bags.rows,
    orders_by_status: Object.fromEntries(ordersByStatus.rows.map(r => [r.status, parseInt(r.count)])),
    kanban,
    low_stock_alerts: lowStock.rows,
    low_bag_alerts: lowBags.rows,
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`✅ Inventory app running at http://localhost:${PORT}`));

// ─── Global error handlers — prevent server crash ─────────────────────────────
process.on("unhandledRejection", (reason) => {
  console.error("⚠️  Unhandled rejection:", reason?.message || reason);
});

process.on("uncaughtException", (err) => {
  console.error("⚠️  Uncaught exception:", err?.message || err);
  // Don't exit — keep the server running
});