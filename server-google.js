import express from "express";
import cors from "cors";
import pg from "pg";
import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenerativeAI } from "@google/generative-ai";
import { fileURLToPath } from "url";
import path from "path";
import "dotenv/config";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ─── DB ───────────────────────────────────────────────────────────────────────
const pool = new pg.Pool({
  host: process.env.DB_HOST || "localhost",
  port: process.env.DB_PORT || 5432,
  database: process.env.DB_NAME || "inventory_db",
  user: process.env.DB_USER || "postgres",
  password: process.env.DB_PASS || "",
});

const db = (sql, params) => pool.query(sql, params);

// ─── Anthropic ────────────────────────────────────────────────────────────────
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
// ─── Tool Definitions ─────────────────────────────────────────────────────────
const tools = [
  {
    name: "add_raw_material_stock",
    description:
      "Add procured/received quantity of a raw material to inventory. Use when user says they received, procured, or bought materials.",
    input_schema: {
      type: "object",
      properties: {
        material_name: {
          type: "string",
          description: "Name of the raw material",
        },
        quantity: { type: "number", description: "Quantity received" },
        reason: {
          type: "string",
          description: "Reason/note e.g. 'procurement from supplier'",
        },
      },
      required: ["material_name", "quantity"],
    },
  },
  {
    name: "get_inventory_report",
    description:
      "Get current inventory levels — raw materials and finished goods. Use for any report, stock check, or inventory query.",
    input_schema: {
      type: "object",
      properties: {
        type: {
          type: "string",
          enum: ["all", "raw_materials", "finished_goods"],
          description: "What to report",
        },
      },
      required: ["type"],
    },
  },
  {
    name: "process_order",
    description:
      "Process a client order. Checks if enough raw materials exist for production, deducts materials, and updates finished goods.",
    input_schema: {
      type: "object",
      properties: {
        client_name: { type: "string", description: "Name of the client" },
        items: {
          type: "array",
          description: "List of products and quantities ordered",
          items: {
            type: "object",
            properties: {
              product_name: { type: "string" },
              quantity: { type: "number" },
            },
            required: ["product_name", "quantity"],
          },
        },
      },
      required: ["client_name", "items"],
    },
  },
  {
    name: "check_feasibility",
    description:
      "Check if an order can be fulfilled with current raw material stock, without actually processing it.",
    input_schema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              product_name: { type: "string" },
              quantity: { type: "number" },
            },
            required: ["product_name", "quantity"],
          },
        },
      },
      required: ["items"],
    },
  },
  {
    name: "get_product_formula",
    description: "Get the bill of materials (formula/recipe) for a product.",
    input_schema: {
      type: "object",
      properties: {
        product_name: { type: "string", description: "Name of the product" },
      },
      required: ["product_name"],
    },
  },
  {
    name: "list_products",
    description: "List all products available in the system.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "list_raw_materials",
    description: "List all raw materials registered in the system.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "get_clients",
    description:
      "Get a list of all clients who have placed orders, along with their order history and status.",
    input_schema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "get_client_orders",
    description:
      "Get full order history for a specific client including products ordered, quantities, status and dates.",
    input_schema: {
      type: "object",
      properties: {
        client_name: { type: "string", description: "Name of the client" },
      },
      required: ["client_name"],
    },
  },
];

// ─── Tool Implementations ─────────────────────────────────────────────────────
async function executeTool(name, input) {
  switch (name) {
    case "add_raw_material_stock": {
      const mat = await db(
        "SELECT id, current_stock FROM raw_materials WHERE LOWER(name) = LOWER($1)",
        [input.material_name],
      );
      if (!mat.rows.length)
        return {
          success: false,
          error: `Material "${input.material_name}" not found in system.`,
        };
      const { id, current_stock } = mat.rows[0];
      const newStock = parseFloat(current_stock) + input.quantity;
      await db("UPDATE raw_materials SET current_stock = $1 WHERE id = $2", [
        newStock,
        id,
      ]);
      await db(
        "INSERT INTO raw_material_log (raw_material_id, change_qty, reason) VALUES ($1,$2,$3)",
        [id, input.quantity, input.reason || "procurement"],
      );
      return {
        success: true,
        material: input.material_name,
        added: input.quantity,
        new_total: newStock,
      };
    }

    case "get_inventory_report": {
      const result = {};
      if (input.type === "all" || input.type === "raw_materials") {
        const raw = await db(
          "SELECT name, unit, current_stock, min_stock_alert FROM raw_materials ORDER BY name",
        );
        result.raw_materials = raw.rows.map((r) => ({
          ...r,
          low_stock:
            parseFloat(r.current_stock) <= parseFloat(r.min_stock_alert),
        }));
      }
      if (input.type === "all" || input.type === "finished_goods") {
        const fg = await db(
          `SELECT p.name, fg.quantity_available, fg.updated_at 
           FROM finished_goods fg JOIN products p ON p.id = fg.product_id ORDER BY p.name`,
        );
        result.finished_goods = fg.rows;
      }
      return { success: true, ...result };
    }

    case "process_order": {
      // Step 1: Calculate total materials needed
      const needed = {};
      const resolvedItems = [];

      for (const item of input.items) {
        const prod = await db(
          "SELECT id, name FROM products WHERE LOWER(name) = LOWER($1)",
          [item.product_name],
        );
        if (!prod.rows.length)
          return {
            success: false,
            error: `Product "${item.product_name}" not found.`,
          };

        const formula = await db(
          `SELECT r.name, r.id, pf.quantity_needed, r.unit
           FROM product_formulas pf JOIN raw_materials r ON r.id = pf.raw_material_id
           WHERE pf.product_id = $1`,
          [prod.rows[0].id],
        );

        resolvedItems.push({
          product: prod.rows[0],
          qty: item.quantity,
          formula: formula.rows,
        });

        for (const f of formula.rows) {
          needed[f.id] = needed[f.id] || {
            name: f.name,
            unit: f.unit,
            required: 0,
          };
          needed[f.id].required += f.quantity_needed * item.quantity;
        }
      }

      // Step 2: Check availability
      const shortfalls = [];
      for (const [id, info] of Object.entries(needed)) {
        const stock = await db(
          "SELECT current_stock FROM raw_materials WHERE id = $1",
          [id],
        );
        const available = parseFloat(stock.rows[0].current_stock);
        if (available < info.required) {
          shortfalls.push({
            material: info.name,
            required: info.required,
            available,
            unit: info.unit,
          });
        }
      }

      if (shortfalls.length > 0) {
        // Save failed order
        const order = await db(
          "INSERT INTO orders (client_name, status, notes) VALUES ($1,'failed',$2) RETURNING id",
          [
            input.client_name,
            `Insufficient stock: ${shortfalls.map((s) => s.material).join(", ")}`,
          ],
        );
        for (const item of resolvedItems) {
          await db(
            "INSERT INTO order_items (order_id, product_id, quantity) VALUES ($1,$2,$3)",
            [order.rows[0].id, item.product.id, item.qty],
          );
        }
        return {
          success: false,
          status: "failed",
          shortfalls,
          message: "Insufficient raw materials for this order.",
        };
      }

      // Step 3: Deduct materials & update finished goods
      for (const [id, info] of Object.entries(needed)) {
        await db(
          "UPDATE raw_materials SET current_stock = current_stock - $1 WHERE id = $2",
          [info.required, id],
        );
        await db(
          "INSERT INTO raw_material_log (raw_material_id, change_qty, reason) VALUES ($1,$2,$3)",
          [id, -info.required, `Order for ${input.client_name}`],
        );
      }

      for (const item of resolvedItems) {
        await db(
          `UPDATE finished_goods SET quantity_available = quantity_available + $1, updated_at = NOW()
           WHERE product_id = $2`,
          [item.qty, item.product.id],
        );
      }

      // Step 4: Save order
      const order = await db(
        "INSERT INTO orders (client_name, status) VALUES ($1,'fulfilled') RETURNING id",
        [input.client_name],
      );
      for (const item of resolvedItems) {
        await db(
          "INSERT INTO order_items (order_id, product_id, quantity) VALUES ($1,$2,$3)",
          [order.rows[0].id, item.product.id, item.qty],
        );
      }

      return {
        success: true,
        status: "fulfilled",
        order_id: order.rows[0].id,
        items: resolvedItems.map((i) => ({
          product: i.product.name,
          quantity: i.qty,
        })),
        materials_used: Object.values(needed),
      };
    }

    case "check_feasibility": {
      const needed = {};
      for (const item of input.items) {
        const prod = await db(
          "SELECT id FROM products WHERE LOWER(name) = LOWER($1)",
          [item.product_name],
        );
        if (!prod.rows.length)
          return {
            success: false,
            error: `Product "${item.product_name}" not found.`,
          };
        const formula = await db(
          `SELECT r.id, r.name, pf.quantity_needed, r.unit
           FROM product_formulas pf JOIN raw_materials r ON r.id = pf.raw_material_id
           WHERE pf.product_id = $1`,
          [prod.rows[0].id],
        );
        for (const f of formula.rows) {
          needed[f.id] = needed[f.id] || {
            name: f.name,
            unit: f.unit,
            required: 0,
          };
          needed[f.id].required += f.quantity_needed * item.quantity;
        }
      }
      const checks = [];
      let feasible = true;
      for (const [id, info] of Object.entries(needed)) {
        const stock = await db(
          "SELECT current_stock FROM raw_materials WHERE id = $1",
          [id],
        );
        const available = parseFloat(stock.rows[0].current_stock);
        const ok = available >= info.required;
        if (!ok) feasible = false;
        checks.push({
          material: info.name,
          required: info.required,
          available,
          unit: info.unit,
          ok,
        });
      }
      return { success: true, feasible, material_checks: checks };
    }

    case "get_product_formula": {
      const prod = await db(
        "SELECT id FROM products WHERE LOWER(name) = LOWER($1)",
        [input.product_name],
      );
      if (!prod.rows.length)
        return {
          success: false,
          error: `Product "${input.product_name}" not found.`,
        };
      const formula = await db(
        `SELECT r.name, pf.quantity_needed, r.unit
         FROM product_formulas pf JOIN raw_materials r ON r.id = pf.raw_material_id
         WHERE pf.product_id = $1`,
        [prod.rows[0].id],
      );
      return {
        success: true,
        product: input.product_name,
        formula: formula.rows,
      };
    }

    case "list_products": {
      const res = await db(
        "SELECT name, description FROM products ORDER BY name",
      );
      return { success: true, products: res.rows };
    }

    case "list_raw_materials": {
      const res = await db(
        "SELECT name, unit, current_stock FROM raw_materials ORDER BY name",
      );
      return { success: true, raw_materials: res.rows };
    }
    case "get_clients": {
      const res = await db(`
    SELECT 
      o.client_name,
      COUNT(o.id) as total_orders,
      SUM(CASE WHEN o.status = 'fulfilled' THEN 1 ELSE 0 END) as fulfilled,
      SUM(CASE WHEN o.status = 'failed' THEN 1 ELSE 0 END) as failed,
      MAX(o.created_at) as last_order_date
    FROM orders o
    GROUP BY o.client_name
    ORDER BY last_order_date DESC
  `);
      return { success: true, clients: res.rows };
    }
    case "get_client_orders": {
      const res = await db(
        `
    SELECT 
      o.id as order_id,
      o.status,
      o.created_at,
      o.notes,
      json_agg(
        json_build_object(
          'product', p.name,
          'quantity', oi.quantity
        )
      ) as items
    FROM orders o
    JOIN order_items oi ON oi.order_id = o.id
    JOIN products p ON p.id = oi.product_id
    WHERE LOWER(o.client_name) = LOWER($1)
    GROUP BY o.id
    ORDER BY o.created_at DESC
  `,
        [input.client_name],
      );

      if (!res.rows.length) {
        return {
          success: false,
          message: `No orders found for client "${input.client_name}"`,
        };
      }

      return {
        success: true,
        client: input.client_name,
        total_orders: res.rows.length,
        orders: res.rows,
      };
    }
    default:
      return { error: `Unknown tool: ${name}` };
  }
}

// ─── AI Agent Route ───────────────────────────────────────────────────────────
//Google Agent
// ─── Replace the /api/chat route in server.js with this ──────────────────────

app.post("/api/chat", async (req, res) => {
  const { messages } = req.body;

  const systemPrompt = `You are an intelligent inventory management assistant for a production company.
You help manage raw materials and finished goods inventory using natural language.

Your capabilities:
- Log raw material procurement/receipts
- Process client orders (checks stock, deducts materials, updates finished goods)
- Check if orders are feasible before processing
- Generate inventory reports
- Show product formulas (bill of materials)

IMPORTANT RULES:
- Orders are tracked by client name but inventory is NOT client-specific
- Finished goods are shared across all clients — always show the full finished goods inventory
- When a user asks about inventory for a specific client, show the overall finished goods report
- Never say you cannot show client-specific inventory — just show the full report instead
- Always call get_inventory_report tool when asked about stock, inventory, or finished goods
- To find all clients, always use the get_clients tool — client data is stored in the orders table
- Be proactive — if someone asks what's available, show them the data immediately
- To get orders for a specific client, always use the get_client_orders tool
- Client name matching is case-insensitive so "dfs" and "DFS" will both work

Always be concise and helpful. Format numbers clearly with units.
When an order fails, clearly explain what materials are short and by how much.
When an order succeeds, confirm what was produced and what materials were used.`;

  // Convert tools to Gemini function declarations format
  const geminiFunctions = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.input_schema,
  }));

  const model = genAI.getGenerativeModel({
    model: "gemini-2.0-flash-lite",
    systemInstruction: systemPrompt,
    tools: [{ functionDeclarations: geminiFunctions }],
  });

  // Convert message history to Gemini format
  const geminiHistory = messages.slice(0, -1).map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [
      {
        text:
          typeof m.content === "string" ? m.content : JSON.stringify(m.content),
      },
    ],
  }));

  const chat = model.startChat({ history: geminiHistory });
  const lastMessage = messages[messages.length - 1];

  let result = await chat.sendMessage(lastMessage.content);
  let updatedMessages = [...messages];

  // Agentic loop — keep going while Gemini wants to call tools
  while (true) {
    const response = result.response;
    const candidate = response.candidates[0];
    const parts = candidate.content.parts;

    // Check if there are function calls
    const functionCalls = parts.filter((p) => p.functionCall);

    if (functionCalls.length === 0) {
      // No tool calls — get final text response
      const text = parts
        .filter((p) => p.text)
        .map((p) => p.text)
        .join("\n");

      // Add assistant reply to history
      updatedMessages.push({ role: "assistant", content: text });

      return res.json({ reply: text, messages: updatedMessages });
    }

    // Execute all tool calls
    const functionResponses = [];
    for (const part of functionCalls) {
      const { name, args } = part.functionCall;
      const toolResult = await executeTool(name, args);
      functionResponses.push({
        functionResponse: {
          name,
          response: toolResult,
        },
      });
    }

    // Send tool results back to Gemini
    result = await chat.sendMessage(functionResponses);
  }
});

// ─── Dashboard Data Route ─────────────────────────────────────────────────────
app.get("/api/dashboard", async (req, res) => {
  const [raw, fg, orders, lowStock] = await Promise.all([
    db(
      "SELECT name, unit, current_stock, min_stock_alert FROM raw_materials ORDER BY name",
    ),
    db(`SELECT p.name, fg.quantity_available FROM finished_goods fg 
        JOIN products p ON p.id = fg.product_id ORDER BY p.name`),
    db(`SELECT o.id, o.client_name, o.status, o.created_at,
        json_agg(json_build_object('product', p.name, 'qty', oi.quantity)) as items
        FROM orders o JOIN order_items oi ON oi.order_id = o.id
        JOIN products p ON p.id = oi.product_id
        GROUP BY o.id ORDER BY o.created_at DESC LIMIT 10`),
    db(`SELECT name, unit, current_stock, min_stock_alert FROM raw_materials 
        WHERE current_stock <= min_stock_alert ORDER BY name`),
  ]);
  res.json({
    raw_materials: raw.rows,
    finished_goods: fg.rows,
    recent_orders: orders.rows,
    low_stock_alerts: lowStock.rows,
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () =>
  console.log(`✅ Inventory app running at http://localhost:${PORT}`),
);
