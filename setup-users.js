// Run this once to create initial users:
// node setup-users.js

import "dotenv/config";
import pg from "pg";
import bcrypt from "bcryptjs";

const pool = new pg.Pool({
  host: process.env.DB_HOST || "localhost",
  port: process.env.DB_PORT || 5432,
  database: process.env.DB_NAME || "inventory_db",
  user: process.env.DB_USER || "postgres",
  password: process.env.DB_PASS || "",
  ssl: process.env.DB_SSL === "true" ? { rejectUnauthorized: false } : false,
});

const users = [
  { username: "viewer",   password: "viewer123",   role: "viewer",             full_name: "View Only User" },
  { username: "store",    password: "store123",    role: "store_manager",      full_name: "Store Manager" },
  { username: "admin",    password: "admin123",    role: "production_manager", full_name: "Production Manager" },
];

for (const u of users) {
  const hash = await bcrypt.hash(u.password, 10);
  await pool.query(
    `INSERT INTO users (username, password_hash, role, full_name)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (username) DO UPDATE SET password_hash=$2, role=$3, full_name=$4`,
    [u.username, hash, u.role, u.full_name]
  );
  console.log(`✅ Created user: ${u.username} (${u.role})`);
}

console.log("\n📋 Default credentials:");
console.log("  viewer  / viewer123  → View only");
console.log("  store   / store123   → Update inventory");
console.log("  admin   / admin123   → Full access");
console.log("\n⚠️  Change these passwords after first login!");

await pool.end();
