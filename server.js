"use strict";
// CRM SDR: server Express + Postgres con login, ruoli e sincronizzazione Attio.
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const bcrypt = require("bcryptjs");
const { Pool } = require("pg");
const attio = require("./attio");

const PORT = process.env.PORT || 3000;
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) { console.error("Manca DATABASE_URL"); process.exit(1); }
const useSSL = process.env.PGSSL === "true" || (/railway|rlwy|amazonaws|supabase|neon/.test(DATABASE_URL) && !/railway\.internal/.test(DATABASE_URL));
const pool = new Pool({ connectionString: DATABASE_URL, ssl: useSSL ? { rejectUnauthorized: false } : false, max: 10 });
const SESSION_DAYS = 30;
const PROD = process.env.NODE_ENV === "production" || !!process.env.RAILWAY_ENVIRONMENT;

// Collezioni ammesse e chi può scriverle
const COLLECTIONS = {
  contatti: "admin", stato: "user", aziende: "user", task: "user", oggi: "user", obiettivi: "admin", config: "admin",
};

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'sdr' CHECK (role IN ('admin','sdr')),
      attio_email TEXT,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE SEQUENCE IF NOT EXISTS docs_seq;
    CREATE TABLE IF NOT EXISTS docs (
      col TEXT NOT NULL,
      id TEXT NOT NULL,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      deleted BOOLEAN NOT NULL DEFAULT FALSE,
      seq BIGINT NOT NULL DEFAULT nextval('docs_seq'),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (col, id)
    );
    CREATE INDEX IF NOT EXISTS docs_seq_idx ON docs(seq);
    CREATE TABLE IF NOT EXISTS attio_links (
      kind TEXT NOT NULL,
      local_id TEXT NOT NULL,
      attio_id TEXT NOT NULL,
      PRIMARY KEY (kind, local_id)
    );
    CREATE TABLE IF NOT EXISTS attio_queue (
      id BIGSERIAL PRIMARY KEY,
      kind TEXT NOT NULL,
      payload JSONB NOT NULL,
      attempts INT NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      last_error TEXT,
      run_after TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      done_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS attio_queue_pending ON attio_queue(status, run_after);
  `);
  // Primo avvio: crea l'admin dalle variabili d'ambiente
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM users");
  if (rows[0].n === 0) {
    const u = (process.env.ADMIN_USERNAME || "admin").trim().toLowerCase();
    const p = process.env.ADMIN_PASSWORD;
    if (!p || p.length < 8) {
      console.warn("ATTENZIONE: nessun utente. Imposta ADMIN_USERNAME e ADMIN_PASSWORD (min 8 caratteri) e riavvia.");
    } else {
      await pool.query("INSERT INTO users(username,name,password_hash,role) VALUES($1,$2,$3,'admin')",
        [u, process.env.ADMIN_NAME || "Admin", await bcrypt.hash(p, 10)]);
      console.log("Creato l'utente admin:", u);
    }
  }
  if (!(await getDoc("config", "campagne"))) await putDoc("config", "campagne", { list: ["USER", "Signitic"] });
}

// ---------- documenti ----------
async function getDoc(col, id) {
  const { rows } = await pool.query("SELECT data FROM docs WHERE col=$1 AND id=$2 AND NOT deleted", [col, id]);
  return rows[0] ? rows[0].data : null;
}
async function putDoc(col, id, data, client) {
  await (client || pool).query(
    `INSERT INTO docs(col,id,data,deleted,seq,updated_at) VALUES($1,$2,$3,false,nextval('docs_seq'),now())
     ON CONFLICT (col,id) DO UPDATE SET data=EXCLUDED.data, deleted=false, seq=nextval('docs_seq'), updated_at=now()`,
    [col, id, JSON.stringify(data)]);
}

// ---------- sessioni ----------
function parseCookies(h) { const o = {}; (h || "").split(";").forEach(p => { const i = p.indexOf("="); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); }); return o; }
async function loadUser(req, res, next) {
  const tok = parseCookies(req.headers.cookie).sid;
  req.user = null;
  if (tok) {
    const { rows } = await pool.query(
      `SELECT u.id,u.username,u.name,u.role,u.attio_email FROM sessions s JOIN users u ON u.id=s.user_id
       WHERE s.token=$1 AND s.expires_at>now() AND u.active`, [tok]);
    if (rows[0]) req.user = rows[0];
  }
  next();
}
function setSession(res, token) {
  res.setHeader("Set-Cookie", `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${PROD ? "; Secure" : ""}`);
}
const needUser = (req, res, next) => req.user ? next() : res.status(401).json({ error: "Accesso richiesto" });
const needAdmin = (req, res, next) => req.user && req.user.role === "admin" ? next() : res.status(403).json({ error: "Solo admin" });
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Tentativi di login: blocco semplice per IP
const loginFails = new Map();
function tooMany(ip) { const f = loginFails.get(ip); return f && f.n >= 8 && Date.now() - f.t < 15 * 60e3; }
function fail(ip) { const f = loginFails.get(ip) || { n: 0, t: Date.now() }; if (Date.now() - f.t > 15 * 60e3) { f.n = 0; f.t = Date.now(); } f.n++; loginFails.set(ip, f); }

// ---------- app ----------
const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "15mb" }));
app.use(wrap(loadUser));
app.use((req, res, next) => { res.setHeader("X-Frame-Options", "DENY"); res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("Referrer-Policy", "same-origin"); next(); });

app.get("/health", (req, res) => res.json({ ok: true }));

app.post("/api/login", wrap(async (req, res) => {
  const ip = req.ip;
  if (tooMany(ip)) return res.status(429).json({ error: "Troppi tentativi. Riprova tra 15 minuti." });
  const username = String(req.body.username || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const { rows } = await pool.query("SELECT * FROM users WHERE username=$1 AND active", [username]);
  const u = rows[0];
  if (!u || !(await bcrypt.compare(password, u.password_hash))) { fail(ip); return res.status(401).json({ error: "Utente o password errati" }); }
  loginFails.delete(ip);
  const token = crypto.randomBytes(32).toString("hex");
  await pool.query("INSERT INTO sessions(token,user_id,expires_at) VALUES($1,$2,now()+($3||' days')::interval)", [token, u.id, String(SESSION_DAYS)]);
  await pool.query("DELETE FROM sessions WHERE expires_at<now()");
  setSession(res, token);
  res.json({ ok: true });
}));
app.post("/api/logout", wrap(async (req, res) => {
  const tok = parseCookies(req.headers.cookie).sid;
  if (tok) await pool.query("DELETE FROM sessions WHERE token=$1", [tok]);
  res.setHeader("Set-Cookie", "sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
  res.json({ ok: true });
}));
app.get("/api/me", needUser, (req, res) => res.json({ id: "u" + req.user.id, username: req.user.username, name: req.user.name, role: req.user.role }));
app.post("/api/me/password", needUser, wrap(async (req, res) => {
  const { oldPassword, newPassword } = req.body || {};
  if (!newPassword || String(newPassword).length < 8) return res.status(400).json({ error: "La nuova password deve avere almeno 8 caratteri" });
  const { rows } = await pool.query("SELECT password_hash FROM users WHERE id=$1", [req.user.id]);
  if (!(await bcrypt.compare(String(oldPassword || ""), rows[0].password_hash))) return res.status(400).json({ error: "Password attuale errata" });
  await pool.query("UPDATE users SET password_hash=$1 WHERE id=$2", [await bcrypt.hash(String(newPassword), 10), req.user.id]);
  res.json({ ok: true });
}));

// Nomi di tutti gli utenti (per mostrare chi ha fatto cosa)
app.get("/api/people", needUser, wrap(async (req, res) => {
  const { rows } = await pool.query("SELECT id,name FROM users");
  res.json(Object.fromEntries(rows.map(r => ["u" + r.id, r.name])));
}));

// ---------- gestione utenti (admin) ----------
app.get("/api/users", needAdmin, wrap(async (req, res) => {
  const { rows } = await pool.query("SELECT id,username,name,role,attio_email,active,created_at FROM users ORDER BY id");
  res.json(rows);
}));
app.post("/api/users", needAdmin, wrap(async (req, res) => {
  const b = req.body || {};
  const username = String(b.username || "").trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,40}$/.test(username)) return res.status(400).json({ error: "Nome utente: 3-40 caratteri tra lettere, numeri, punto, trattino" });
  if (!b.password || String(b.password).length < 8) return res.status(400).json({ error: "La password deve avere almeno 8 caratteri" });
  const role = b.role === "admin" ? "admin" : "sdr";
  try {
    await pool.query("INSERT INTO users(username,name,password_hash,role,attio_email) VALUES($1,$2,$3,$4,$5)",
      [username, String(b.name || username).slice(0, 80), await bcrypt.hash(String(b.password), 10), role, b.attio_email ? String(b.attio_email).trim() : null]);
  } catch (e) { if (e.code === "23505") return res.status(400).json({ error: "Nome utente già esistente" }); throw e; }
  res.json({ ok: true });
}));
app.patch("/api/users/:id", needAdmin, wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10); const b = req.body || {};
  if (id === req.user.id && (b.active === false || b.role === "sdr")) return res.status(400).json({ error: "Non puoi disattivare o declassare te stesso" });
  if (b.name != null) await pool.query("UPDATE users SET name=$1 WHERE id=$2", [String(b.name).slice(0, 80), id]);
  if (b.role) await pool.query("UPDATE users SET role=$1 WHERE id=$2", [b.role === "admin" ? "admin" : "sdr", id]);
  if (b.attio_email !== undefined) await pool.query("UPDATE users SET attio_email=$1 WHERE id=$2", [b.attio_email ? String(b.attio_email).trim() : null, id]);
  if (b.active !== undefined) { await pool.query("UPDATE users SET active=$1 WHERE id=$2", [!!b.active, id]); if (!b.active) await pool.query("DELETE FROM sessions WHERE user_id=$1", [id]); }
  if (b.password) {
    if (String(b.password).length < 8) return res.status(400).json({ error: "La password deve avere almeno 8 caratteri" });
    await pool.query("UPDATE users SET password_hash=$1 WHERE id=$2", [await bcrypt.hash(String(b.password), 10), id]);
    await pool.query("DELETE FROM sessions WHERE user_id=$1", [id]);
  }
  res.json({ ok: true });
}));

// ---------- dati ----------
// Sincronizzazione: tutti i documenti cambiati dopo `since`
app.get("/api/sync", needUser, wrap(async (req, res) => {
  const since = parseInt(req.query.since, 10) || 0;
  const { rows } = await pool.query(
    `SELECT col,id,data,deleted,seq FROM docs WHERE seq>$1 ${since === 0 ? "AND NOT deleted" : ""} ORDER BY seq LIMIT 20000`, [since]);
  const max = rows.length ? rows[rows.length - 1].seq : since;
  res.json({ seq: Number(max), docs: rows.map(r => ({ col: r.col, id: r.id, data: r.data, deleted: r.deleted })) });
}));

function canWrite(req, col) {
  const need = COLLECTIONS[col];
  if (!need) return false;
  return need === "user" || req.user.role === "admin";
}
const validId = id => /^[A-Za-z0-9_\-.:@]{1,120}$/.test(id);

async function writeDoc(req, col, id, mode, body) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("SELECT data FROM docs WHERE col=$1 AND id=$2 AND NOT deleted FOR UPDATE", [col, id]);
    const prev = rows[0] ? rows[0].data : null;
    let next = null;
    if (mode === "delete") {
      await client.query("UPDATE docs SET deleted=true, data='{}'::jsonb, seq=nextval('docs_seq'), updated_at=now() WHERE col=$1 AND id=$2", [col, id]);
    } else {
      if (mode === "update" && !prev) { await client.query("ROLLBACK"); return { status: 404 }; }
      next = mode === "update" ? Object.assign({}, prev, body) : body;
      // Gli SDR non possono cambiare la lista del giorno di un collega
      if (col === "oggi" && req.user.role !== "admin" && next.uid && next.uid !== "u" + req.user.id) { await client.query("ROLLBACK"); return { status: 403 }; }
      await putDoc(col, id, next, client);
    }
    await client.query("COMMIT");
    attio.onWrite({ col, id, prev, next, user: req.user }).catch(e => console.error("attio enqueue", e.message));
    return { status: 200 };
  } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; } finally { client.release(); }
}

app.put("/api/docs/:col/:id", needUser, wrap(async (req, res) => {
  const { col, id } = req.params;
  if (!canWrite(req, col) || !validId(id)) return res.status(403).json({ error: "Non hai i permessi per salvare qui" });
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) return res.status(400).json({ error: "Dati non validi" });
  const r = await writeDoc(req, col, id, "set", req.body);
  res.status(r.status).json({ ok: r.status === 200 });
}));
app.patch("/api/docs/:col/:id", needUser, wrap(async (req, res) => {
  const { col, id } = req.params;
  if (!canWrite(req, col) || !validId(id)) return res.status(403).json({ error: "Non hai i permessi per salvare qui" });
  const r = await writeDoc(req, col, id, "update", req.body || {});
  res.status(r.status).json({ ok: r.status === 200 });
}));
app.delete("/api/docs/:col/:id", needUser, wrap(async (req, res) => {
  const { col, id } = req.params;
  if (!canWrite(req, col) || !validId(id)) return res.status(403).json({ error: "Non hai i permessi" });
  const r = await writeDoc(req, col, id, "delete");
  res.status(r.status).json({ ok: true });
}));

// ---------- import contatti (admin) ----------
const SICILIA = /sicil|palermo|catania|messina|siracusa|syracuse|ragusa|trapani|agrigento|caltanissetta|enna|marsala|gela|acireale|bagheria/i;
const SARDEGNA = /sardegna|sardinia|cagliari|sassari|nuoro|oristano|olbia|alghero|carbonia|iglesias|quartu/i;
function pick(row, names) { for (const n of names) { const k = Object.keys(row).find(k => k.trim().toLowerCase() === n); if (k && row[k] != null && String(row[k]).trim() !== "") return String(row[k]).trim(); } return ""; }
app.post("/api/import", needAdmin, wrap(async (req, res) => {
  const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows : null;
  if (!rows || !rows.length) return res.status(400).json({ error: "Nessuna riga da importare" });
  const { rows: blocks } = await pool.query("SELECT id,data FROM docs WHERE col='contatti' AND NOT deleted ORDER BY id");
  const existing = []; blocks.forEach(b => existing.push(...(b.data.items || [])));
  let maxC = 0, maxA = 0; const aidByName = new Map(); const seen = new Set();
  for (const c of existing) {
    maxC = Math.max(maxC, parseInt(String(c.id).replace(/\D/g, ""), 10) || 0);
    maxA = Math.max(maxA, parseInt(String(c.aid).replace(/\D/g, ""), 10) || 0);
    if (c.az) aidByName.set(c.az.trim().toLowerCase(), c.aid);
    seen.add(((c.em || "") + "|" + (c.n || "") + "|" + (c.c || "") + "|" + (c.az || "")).toLowerCase());
  }
  const fresh = []; let skipped = 0;
  for (const r of rows) {
    const c = {
      n: pick(r, ["first name", "nome"]), c: pick(r, ["last name", "cognome"]), t: pick(r, ["title", "ruolo"]),
      az: pick(r, ["company name for emails", "company name", "company", "azienda"]), em: pick(r, ["email"]),
      sen: pick(r, ["seniority"]), dep: pick(r, ["departments"]), sub: pick(r, ["sub departments"]),
      tel: pick(r, ["mobile phone", "cellulare", "phone", "telefono"]), set: pick(r, ["industry", "settore"]),
      li: pick(r, ["person linkedin url"]), web: pick(r, ["website", "sito"]), lia: pick(r, ["company linkedin url"]),
      ind: pick(r, ["address", "indirizzo"]), cit: pick(r, ["city", "città", "citta"]),
    };
    const az2 = pick(r, ["company name"]); if (az2) c.az = az2;
    const dip = parseInt(pick(r, ["# employees", "employees", "dipendenti"]), 10); if (Number.isFinite(dip)) c.dip = dip;
    if (!c.n && !c.c && !c.az) { skipped++; continue; }
    const key = ((c.em || "") + "|" + (c.n || "") + "|" + (c.c || "") + "|" + (c.az || "")).toLowerCase();
    if (seen.has(key)) { skipped++; continue; } seen.add(key);
    const loc = (c.ind || "") + " " + (c.cit || "");
    c.reg = SICILIA.test(loc) ? "Sicilia" : SARDEGNA.test(loc) ? "Sardegna" : "Altro";
    if (c.tel) c.tel = c.tel.replace(/^'/, "");
    if (c.web && !/^https?:\/\//i.test(c.web)) c.web = "https://" + c.web;
    const nk = (c.az || "Senza azienda").trim().toLowerCase();
    if (!aidByName.has(nk)) { maxA++; aidByName.set(nk, "a" + String(maxA).padStart(4, "0")); }
    c.aid = aidByName.get(nk);
    maxC++; c.id = "c" + String(maxC).padStart(4, "0");
    for (const k of Object.keys(c)) if (c[k] === "") delete c[k];
    fresh.push(c);
  }
  // Riempie l'ultimo blocco e poi crea blocchi nuovi da 100
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    let queue = fresh.slice();
    let last = blocks[blocks.length - 1];
    let nextBlock = blocks.length;
    if (last && (last.data.items || []).length < 100 && queue.length) {
      const items = (last.data.items || []).concat(queue.splice(0, 100 - last.data.items.length));
      await putDoc("contatti", last.id, { items, n: items.length }, client);
    }
    while (queue.length) {
      const items = queue.splice(0, 100);
      await putDoc("contatti", "b" + String(nextBlock++).padStart(2, "0"), { items, n: items.length }, client);
    }
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  res.json({ ok: true, imported: fresh.length, skipped, companies: new Set(fresh.map(c => c.aid)).size });
}));

// ---------- Attio (admin) ----------
app.get("/api/attio/status", needAdmin, wrap(async (req, res) => res.json(await attio.status())));
app.post("/api/attio/test", needAdmin, wrap(async (req, res) => res.json(await attio.test())));
app.post("/api/attio/retry", needAdmin, wrap(async (req, res) => { await pool.query("UPDATE attio_queue SET status='pending',attempts=0,run_after=now() WHERE status='failed'"); res.json({ ok: true }); }));

// ---------- pagine ----------
const pub = path.join(__dirname, "public");
app.get("/login", (req, res) => req.user ? res.redirect("/") : res.sendFile(path.join(pub, "login.html")));
app.get("/", (req, res) => req.user ? res.sendFile(path.join(pub, "index.html")) : res.redirect("/login"));
app.use(express.static(pub, { index: false, maxAge: "5m" }));

app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: "Errore del server" }); });

migrate().then(() => {
  attio.init(pool, { getDoc });
  app.listen(PORT, () => console.log("CRM SDR in ascolto sulla porta " + PORT));
}).catch(e => { console.error("Avvio non riuscito", e); process.exit(1); });
