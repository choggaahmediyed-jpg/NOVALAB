"use strict";
const [NMAJ, NMIN] = process.versions.node.split(".").map(Number);
if (NMAJ < 22 || (NMAJ === 22 && NMIN < 13)) {
  console.error("ERREUR : Node.js " + process.versions.node + " est trop ancien. Installez Node.js 22.13 ou plus recent (version LTS) : https://nodejs.org");
  process.exit(1);
}
const fs = require("fs"), path = require("path"), crypto = require("crypto");
// .env minimal (sans dépendance)
try {
  for (const l of fs.readFileSync(path.join(__dirname, ".env"), "utf8").split(/\r?\n/)) {
    const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch (e) { /* pas de .env */ }

const express = require("express");
const { DatabaseSync } = require("node:sqlite"); // SQLite intégré à Node (22.13+), aucune compilation
const WIL = require("./wilayas.json");
const PORT = +process.env.PORT || 3000;
const PASS = process.env.ADMIN_PASSWORD || "";
if (PASS.length < 8) {
  console.error("ERREUR : définissez ADMIN_PASSWORD (8 caractères minimum) dans le fichier .env");
  process.exit(1);
}
const KEY = crypto.createHash("sha256").update("lyana:" + PASS).digest();
const STATUSES = ["new", "confirmed", "shipped", "delivered", "cancelled", "returned"];

fs.mkdirSync(path.join(__dirname, "data"), { recursive: true });
const db = new DatabaseSync(process.env.DB_FILE || path.join(__dirname, "data", "shop.db"));
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
db.exec(`
CREATE TABLE IF NOT EXISTS products(
  id INTEGER PRIMARY KEY, category TEXT NOT NULL, name_fr TEXT NOT NULL, name_ar TEXT NOT NULL,
  price INTEGER NOT NULL CHECK(price >= 0), active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS orders(
  id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
  status TEXT NOT NULL DEFAULT 'new', name TEXT NOT NULL, phone TEXT NOT NULL, wilaya TEXT NOT NULL,
  commune TEXT NOT NULL, address TEXT NOT NULL DEFAULT '', delivery TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '',
  subtotal INTEGER NOT NULL, lang TEXT NOT NULL DEFAULT 'fr');
CREATE TABLE IF NOT EXISTS order_items(
  id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL, name TEXT NOT NULL, price INTEGER NOT NULL, qty INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, created_at);
`);
if (!db.prepare("SELECT 1 FROM products LIMIT 1").get()) {
  // Prix de départ INDICATIFS : modifiez-les depuis la page /admin
  const ins = db.prepare("INSERT INTO products VALUES (?,?,?,?,?,1)");
  ins.run(1, "skin", "Crème Peau claire", "كريم تفتيح البشرة", 2800);
  ins.run(2, "hair", "Sérum Anti-Chute", "سيروم مضاد للتساقط", 3200);
  ins.run(3, "skin", "Crème de Soie", "كريم الحرير", 2600);
}

const app = express();
app.disable("x-powered-by");
if (process.env.TRUST_PROXY) app.set("trust proxy", process.env.TRUST_PROXY === "true" ? true : +process.env.TRUST_PROXY || process.env.TRUST_PROXY);
app.use((req, res, next) => {
  res.set({
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; media-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin", "X-Frame-Options": "DENY"
  });
  if (req.path.startsWith("/admin") || req.path.startsWith("/api/admin")) res.set("X-Robots-Tag", "noindex");
  next();
});
app.use(express.json({ limit: "20kb" }));

// ---- limiteur simple en mémoire ----
const hits = new Map();
const limit = (name, max, ms) => (req, res, next) => {
  const k = name + ":" + req.ip, now = Date.now();
  const a = (hits.get(k) || []).filter(t => now - t < ms);
  if (a.length >= max) return res.status(429).json({ error: "too_many_requests" });
  a.push(now); hits.set(k, a); next();
};
setInterval(() => { const now = Date.now(); for (const [k, a] of hits) if (!a.some(t => now - t < 3600e3)) hits.delete(k); }, 600e3).unref();

// ---- session admin (cookie signé HMAC) ----
const sign = exp => crypto.createHmac("sha256", KEY).update(String(exp)).digest("hex");
const cookie = req => Object.fromEntries((req.headers.cookie || "").split(/;\s*/).map(c => c.split(/=(.*)/s).slice(0, 2)));
function isAdmin(req) {
  const [exp, sig] = (cookie(req).adm || "").split(".");
  if (!exp || !sig || +exp < Date.now()) return false;
  const good = Buffer.from(sign(exp)), got = Buffer.from(sig);
  return good.length === got.length && crypto.timingSafeEqual(good, got);
}
const needAdmin = (req, res, next) => isAdmin(req) ? next() : res.status(401).json({ error: "unauthorized" });
const needJson = (req, res, next) => req.is("application/json") ? next() : res.status(415).json({ error: "json_required" });

// ---- API publique ----
app.get("/api/products", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(db.prepare("SELECT id, price, active FROM products").all());
});

app.get("/api/wilayas", (req, res) => res.json(WIL));

const str = (v, min, max) => { v = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : ""; return v.length >= min && v.length <= max ? v : null; };
const getProd = db.prepare("SELECT * FROM products WHERE id = ? AND active = 1");
const insOrder = db.prepare("INSERT INTO orders(name,phone,wilaya,commune,address,delivery,notes,subtotal,lang) VALUES (?,?,?,?,?,?,?,?,?)");
const insItem = db.prepare("INSERT INTO order_items(order_id,product_id,name,price,qty) VALUES (?,?,?,?,?)");

app.post("/api/orders", limit("order", 30, 3600e3), needJson, (req, res) => {
  const b = req.body || {};
  if (b.website) return res.json({ ok: true, ref: "LY-00000" }); // champ piège pour les robots
  const bad = f => res.status(400).json({ error: "invalid", field: f });
  const name = str(b.name, 2, 80); if (!name) return bad("name");
  const raw = String(b.phone || "").replace(/[\s.\-()]/g, "");
  const m = raw.match(/^(?:\+213|00213|0)([567]\d{8})$/); if (!m) return bad("phone");
  const wil = WIL.find(w => w.fr === b.wilaya); if (!wil) return bad("wilaya");
  const commune = str(b.commune, 2, 60); if (!commune) return bad("commune");
  const delivery = b.delivery === "desk" ? "desk" : b.delivery === "home" ? "home" : null; if (!delivery) return bad("delivery");
  const address = str(b.address || "", delivery === "home" ? 5 : 0, 200); if (address === null) return bad("address");
  const notes = str(b.notes || "", 0, 300); if (notes === null) return bad("notes");
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > 20) return bad("items");
  const qty = new Map();
  for (const it of b.items) {
    const id = Number.isInteger(it && it.id) ? it.id : 0, q = Number.isInteger(it && it.qty) ? it.qty : 0;
    if (!id || q < 1 || q > 20) return bad("items");
    qty.set(id, Math.min(20, (qty.get(id) || 0) + q));
  }
  const lines = [];
  for (const [id, q] of qty) { const p = getProd.get(id); if (!p) return bad("items"); lines.push([p, q]); }
  const subtotal = lines.reduce((s, [p, q]) => s + p.price * q, 0); // prix toujours relus en base
  let id;
  db.exec("BEGIN");
  try {
    id = insOrder.run(name, "0" + m[1], wil.fr, commune, address, delivery, notes, subtotal, b.lang === "ar" ? "ar" : "fr").lastInsertRowid;
    for (const [p, q] of lines) insItem.run(id, p.id, p.name_fr, p.price, q);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  res.status(201).json({ ok: true, ref: "LY-" + String(id).padStart(5, "0"), subtotal });
});

// ---- API admin ----
app.post("/api/admin/login", limit("login", 10, 900e3), needJson, (req, res) => {
  const h = s => crypto.createHash("sha256").update(String(s)).digest();
  if (!crypto.timingSafeEqual(h(req.body && req.body.password), h(PASS))) return res.status(401).json({ error: "bad_password" });
  const exp = Date.now() + 12 * 3600e3;
  const secure = req.secure ? "; Secure" : "";
  res.set("Set-Cookie", `adm=${exp}.${sign(exp)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${secure}`).json({ ok: true });
});
app.post("/api/admin/logout", (req, res) => { res.set("Set-Cookie", "adm=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0").json({ ok: true }); });
app.get("/api/admin/me", needAdmin, (req, res) => res.json({ ok: true }));

function listOrders(status, q) {
  const w = [], a = [];
  if (STATUSES.includes(status)) { w.push("status = ?"); a.push(status); }
  if (q) { w.push("(name LIKE ? OR phone LIKE ? OR wilaya LIKE ? OR id = ?)"); const l = "%" + q.replace(/[%_]/g, "") + "%"; a.push(l, l, l, parseInt(q.replace(/\D/g, ""), 10) || 0); }
  const orders = db.prepare(`SELECT * FROM orders ${w.length ? "WHERE " + w.join(" AND ") : ""} ORDER BY id DESC LIMIT 500`).all(...a);
  const items = db.prepare("SELECT * FROM order_items WHERE order_id = ?");
  return orders.map(o => ({ ...o, ref: "LY-" + String(o.id).padStart(5, "0"), items: items.all(o.id) }));
}
app.get("/api/admin/orders", needAdmin, (req, res) => res.json(listOrders(req.query.status, String(req.query.q || "").slice(0, 60))));
app.patch("/api/admin/orders/:id", needAdmin, needJson, (req, res) => {
  if (!STATUSES.includes(req.body && req.body.status)) return res.status(400).json({ error: "invalid" });
  const r = db.prepare("UPDATE orders SET status = ? WHERE id = ?").run(req.body.status, +req.params.id);
  r.changes ? res.json({ ok: true }) : res.status(404).json({ error: "not_found" });
});
app.get("/api/admin/products", needAdmin, (req, res) => res.json(db.prepare("SELECT * FROM products").all()));
app.put("/api/admin/products/:id", needAdmin, needJson, (req, res) => {
  const price = req.body && req.body.price, active = req.body && req.body.active ? 1 : 0;
  if (!Number.isInteger(price) || price < 0 || price > 10000000) return res.status(400).json({ error: "invalid" });
  const r = db.prepare("UPDATE products SET price = ?, active = ? WHERE id = ?").run(price, active, +req.params.id);
  r.changes ? res.json({ ok: true }) : res.status(404).json({ error: "not_found" });
});
app.get("/api/admin/export.csv", needAdmin, (req, res) => {
  const cell = v => { v = String(v ?? ""); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return '"' + v.replace(/"/g, '""') + '"'; };
  const rows = [["Réf", "Date", "Statut", "Nom", "Téléphone", "Wilaya", "Commune", "Adresse", "Livraison", "Produits", "Total (DA)", "Notes"]];
  for (const o of listOrders("", "")) rows.push([o.ref, o.created_at, o.status, o.name, o.phone, o.wilaya, o.commune, o.address, o.delivery === "home" ? "Domicile" : "Bureau", o.items.map(i => `${i.name} x${i.qty}`).join(" | "), o.subtotal, o.notes]);
  res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="commandes-lyana.csv"' });
  res.send("\ufeff" + rows.map(r => r.map(cell).join(",")).join("\r\n"));
});

// ---- fichiers statiques ----
app.get("/admin", (req, res) => res.sendFile(path.join(__dirname, "public", "admin.html")));
app.use(express.static(path.join(__dirname, "public"), { maxAge: "7d", setHeaders: (res, p) => { if (/\.(html|js|css)$/.test(p)) res.set("Cache-Control", "no-cache"); } }));
app.use("/api", (req, res) => res.status(404).json({ error: "not_found" }));
app.use((err, req, res, next) => { console.error(err.message); res.status(err.status || 500).json({ error: "server_error" }); });

app.listen(PORT, () => console.log(`Lyana Cosmetics → http://localhost:${PORT}   (admin : /admin)`));
