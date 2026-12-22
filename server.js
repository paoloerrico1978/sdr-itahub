"use strict";
// Ponte (CRM BDR): server Express + Postgres con login, ruoli e sincronizzazione Attio.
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

// Ruoli: superadmin > admin > sdr
const ROLES = ["superadmin", "admin", "sdr"];
const isAdminRole = r => r === "admin" || r === "superadmin";
const SEED_USERS = [
  ["erricopaolo78@gmail.com", "superadmin"],
  ["paolo.errico@advision.it", "superadmin"],
  ["alice.migneco@advision.it", "admin"],
  ["denise.guerrera@positivegroup.com", "sdr"],
  ["filippo.bella@positivegroup.com", "sdr"],
  ["francesca.vertaldi@positivegroup.com", "sdr"],
  ["giorgia.vittorio@positivegroup.com", "sdr"],
  ["gaetano.maira@positivegroup.com", "sdr"],
];
function nameFromEmail(e) {
  const local = String(e).split("@")[0].replace(/\d+$/, "");
  return local.split(/[._-]+/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(" ") || e;
}
const VALID_USERNAME = /^[a-z0-9._+-]{2,64}(@[a-z0-9.-]{2,120}\.[a-z]{2,})?$/;
const sha = t => crypto.createHash("sha256").update(t).digest("hex");

// Collezioni ammesse e chi può scriverle
const COLLECTIONS = {
  contatti: "admin", assegna: "admin", demo: "admin", stato: "user", aziende: "user", task: "user", oggi: "user", obiettivi: "admin", config: "admin", tel: "admin", script: "admin", blacklist: "admin",
};

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'sdr',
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
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS ext_uso (id BIGSERIAL PRIMARY KEY, at TIMESTAMPTZ NOT NULL DEFAULT now(), servizio TEXT NOT NULL, azione TEXT, user_id INT, aid TEXT, cid TEXT, rif TEXT, crediti NUMERIC NOT NULL DEFAULT 0, ok BOOLEAN NOT NULL DEFAULT true, errore TEXT);
    CREATE TABLE IF NOT EXISTS ai_uso (id BIGSERIAL PRIMARY KEY, at TIMESTAMPTZ NOT NULL DEFAULT now(), user_id INT, funzione TEXT, modello TEXT, costo NUMERIC NOT NULL DEFAULT 0, tok_in INT, tok_out INT, secondi NUMERIC, ok BOOLEAN NOT NULL DEFAULT true);
    CREATE INDEX IF NOT EXISTS ai_uso_at ON ai_uso(at);
    ALTER TABLE ext_uso ADD COLUMN IF NOT EXISTS euro NUMERIC NOT NULL DEFAULT 0;
    CREATE TABLE IF NOT EXISTS tm_ordini (quote_id TEXT PRIMARY KEY, at TIMESTAMPTZ NOT NULL DEFAULT now(), user_id INT, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS import_log (id SERIAL PRIMARY KEY, at TIMESTAMPTZ NOT NULL DEFAULT now(), user_id INT, file TEXT, righe INT, esito JSONB, dettagli JSONB);
    ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
    ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS invite_hash TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS invite_expires TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS profilo JSONB;
  `);
  // Primo avvio: crea l'admin dalle variabili d'ambiente
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM users");
  if (rows[0].n === 0) {
    const u = (process.env.ADMIN_USERNAME || "admin").trim().toLowerCase();
    const p = process.env.ADMIN_PASSWORD;
    if (!p || p.length < 8) {
      console.warn("ATTENZIONE: nessun utente. Imposta ADMIN_USERNAME e ADMIN_PASSWORD (min 8 caratteri) e riavvia.");
    } else {
      await pool.query("INSERT INTO users(username,name,password_hash,role,attio_email) VALUES($1,$2,$3,'superadmin',$4)",
        [u, process.env.ADMIN_NAME || nameFromEmail(u), await bcrypt.hash(p, 10), u.includes("@") ? u : null]);
      console.log("Creato il super admin:", u);
    }
  }
  // Utenti iniziali, creati una sola volta e senza password: l'admin genera per ciascuno il link per impostarla
  const seeded = await pool.query("SELECT 1 FROM meta WHERE key='seed_users_v1'");
  if (!seeded.rows.length) {
    for (const [email, role] of SEED_USERS) {
      await pool.query("INSERT INTO users(username,name,password_hash,role,attio_email) VALUES($1,$2,NULL,$3,$1) ON CONFLICT (username) DO NOTHING",
        [email, nameFromEmail(email), role]);
    }
    await pool.query("INSERT INTO meta(key,value) VALUES('seed_users_v1',now()::text)");
    console.log("Utenti iniziali creati:", SEED_USERS.length);
  }
  // Se il super admin indicato nelle variabili non ha ancora una password, gliela imposta
  if (process.env.ADMIN_USERNAME && process.env.ADMIN_PASSWORD && process.env.ADMIN_PASSWORD.length >= 8) {
    const r = await pool.query("UPDATE users SET password_hash=$1 WHERE username=$2 AND password_hash IS NULL",
      [await bcrypt.hash(process.env.ADMIN_PASSWORD, 10), process.env.ADMIN_USERNAME.trim().toLowerCase()]);
    if (r.rowCount) console.log("Password iniziale impostata per", process.env.ADMIN_USERNAME);
  }
  if (!(await getDoc("config", "campagne"))) await putDoc("config", "campagne", { list: ["USER", "Signitic"] });
}

// ---------- documenti ----------
async function getDoc(col, id) {
  const { rows } = await pool.query("SELECT data FROM docs WHERE col=$1 AND id=$2 AND NOT deleted", [col, id]);
  return rows[0] ? rows[0].data : null;
}
// Campagne: stato/<cid>@<camp>, aziende/<aid>@<camp>, assegna/<aid>@<camp>; aziende/<aid> resta condiviso (fisso)
const slugC = n => String(n || "Generale").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "generale";
const baseOf = id => String(id).split("@")[0];
// Accenti rovinati da un CSV UTF-8 letto come Mac Roman ("Katan√®" invece di "Katanè"): si ricostruiscono i byte e si rilegge in UTF-8.
// Una stringa giusta non cambia: i suoi caratteri non formano UTF-8 valido una volta riportati a byte.
const MACR = (() => { const d = new TextDecoder("macintosh"), m = new Map(); for (let b = 128; b < 256; b++) m.set(d.decode(Uint8Array.of(b)), b); return m; })();
function fixMojibake(s) {
  if (typeof s !== "string" || !/[^\x00-\x7f]/.test(s)) return s;
  // ogni gruppo di caratteri non ASCII si prova da solo: "Richiamare · Aj√≤" → "Richiamare · Ajò"
  return s.replace(/[^\x00-\x7f]+/g, run => {
    const out = []; for (const ch of run) { if (!MACR.has(ch)) return run; out.push(MACR.get(ch)); }
    try { return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(out)); } catch (e) { return run; }
  });
}
function fixMojibakeDeep(v) { if (typeof v === "string") return fixMojibake(v); if (Array.isArray(v)) return v.map(fixMojibakeDeep); if (v && typeof v === "object") { const o = {}; for (const k of Object.keys(v)) o[k] = fixMojibakeDeep(v[k]); return o; } return v; }
// Script telefonici per i BDR: alla prima partenza si carica lo script Signitic (poi li gestisce l'admin)
async function seedScript() {
  // ogni script si carica una volta sola (se l'admin lo cancella non torna)
  const SEED = [
    { id: "signitic-outbound", file: "script-signitic.html", titolo: "Signitic · Outbound", campagna: "Signitic", tipo: "Outbound", ordine: 1 },
    { id: "user-freddo", file: "script-user.html", titolo: "User · Chiamata a freddo", campagna: "USER", tipo: "Chiamata a freddo", ordine: 2 },
  ];
  for (const x of SEED) {
    const { rows } = await pool.query("SELECT 1 FROM docs WHERE col='script' AND id=$1", [x.id]); if (rows[0]) continue;
    let html = ""; try { html = require("fs").readFileSync(path.join(__dirname, "seed", x.file), "utf8"); } catch (e) { continue; }
    await putDoc("script", x.id, { titolo: x.titolo, campagna: x.campagna, tipo: x.tipo, html, ordine: x.ordine, at: new Date().toISOString(), by: "seed" }, null);
    console.log("script caricato: " + x.titolo);
  }
}
async function putDoc(col, id, data, client) {
  // le schede azienda/stato si leggono per "bucket": senza il campo non arrivano alle pagine
  if ((col === "aziende" || col === "stato") && data && data.bucket == null) data = Object.assign({}, data, { bucket: (parseInt(baseOf(id).replace(/\D/g, ""), 10) || 0) % 4 });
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
const needAdmin = (req, res, next) => req.user && isAdminRole(req.user.role) ? next() : res.status(403).json({ error: "Solo admin" });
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
// contesto della richiesta: chi e su quale azienda, per il registro di Arricchitore e Apollo
const { AsyncLocalStorage } = require("async_hooks"); const reqCtx = new AsyncLocalStorage();
app.use((req, res, next) => reqCtx.run({ req }, next));
async function logExt(servizio, azione, crediti, ok, extra) {
  try {
    const st = reqCtx.getStore(), req = st && st.req, b = (req && req.body) || {}, pr = (req && req.params) || {};
    const aid = String((extra && extra.aid) || pr.aid || b.aid || "").slice(0, 60) || null, cid = String((extra && extra.cid) || b.cid || "").slice(0, 60) || null;
    const uidX = extra && extra.uid != null ? parseInt(String(extra.uid).replace(/\D/g, ""), 10) : NaN;
    await pool.query("INSERT INTO ext_uso(servizio,azione,user_id,aid,cid,rif,crediti,ok,errore,euro) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
      [servizio, azione, Number.isFinite(uidX) ? uidX : req && req.user ? req.user.id : null, aid, cid, extra && extra.rif ? String(extra.rif).slice(0, 200) : null, Number(crediti) || 0, !!ok, extra && extra.errore ? String(extra.errore).slice(0, 300) : null, Number(extra && extra.euro) || 0]);
  } catch (e) { console.error("logExt", e.message); }
}
// Budget mensile di arricchimenti per BDR (config/budget {arr, apollo, per:{u<id>:{arr,apollo}}}, default 100 + 100). Gli admin non hanno limite.
const BDG_AZ = { Arricchitore: ["Arricchisci azienda", "Dati per nuova azienda"], Apollo: ["Aggiungi persone (arricchimento)"] };
async function bdgLimiti(uid) {
  const c = (await getDoc("config", "budget")) || {}, p = (c.per || {})["u" + uid] || {};
  const n = (v, d) => v !== "" && v != null && Number.isFinite(+v) ? Math.max(0, +v) : d;
  return { Arricchitore: n(p.arr, n(c.arr, 100)), Apollo: n(p.apollo, n(c.apollo, 100)) };
}
async function bdgUsati(uid) {
  const { rows } = await pool.query(`SELECT user_id, servizio, SUM(CASE WHEN servizio='Apollo' THEN crediti ELSE 1 END)::float n FROM ext_uso
    WHERE ok AND azione = ANY($1) AND to_char(at AT TIME ZONE 'Europe/Rome','YYYY-MM') = to_char(now() AT TIME ZONE 'Europe/Rome','YYYY-MM')${uid != null ? " AND user_id=$2" : ""} GROUP BY 1,2`,
    uid != null ? [[...BDG_AZ.Arricchitore, ...BDG_AZ.Apollo], uid] : [[...BDG_AZ.Arricchitore, ...BDG_AZ.Apollo]]);
  return rows;
}
async function bdgStato(user) {
  const lim = await bdgLimiti(user.id), u = await bdgUsati(user.id), out = { admin: isAdminRole(user.role) };
  for (const sv of ["Arricchitore", "Apollo"]) out[sv] = { usati: (u.find(r => r.servizio === sv) || { n: 0 }).n, limite: lim[sv] };
  return out;
}
// blocca se lo BDR supera il budget del mese con altri n arricchimenti
async function bdgCheck(servizio, n) {
  const st = reqCtx.getStore(), user = st && st.req && st.req.user; if (!user || isAdminRole(user.role)) return;
  const b = (await bdgStato(user))[servizio], resto = b.limite - b.usati;
  if (resto < (n || 1)) throw aiErr(resto <= 0 ? `Hai finito il budget di ${servizio} del mese (${b.usati}/${b.limite} arricchimenti). Chiedi all'admin di alzarlo.` : `Ti restano ${resto} arricchimenti ${servizio} questo mese: scegline al massimo ${resto}.`, 429);
}
app.get("/api/budget", needUser, wrap(async (req, res) => res.json(await bdgStato(req.user))));
app.use((req, res, next) => { try { if (req.user && typeof calllogApi !== "undefined" && calllogApi.appSeen) calllogApi.appSeen(req); } catch (e) {} next(); });
app.use((req, res, next) => { res.setHeader("X-Frame-Options", "DENY"); res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("Referrer-Policy", "same-origin"); next(); });

app.get("/health", (req, res) => res.json({ ok: true }));

app.post("/api/login", wrap(async (req, res) => {
  const ip = req.ip;
  if (tooMany(ip)) return res.status(429).json({ error: "Troppi tentativi. Riprova tra 15 minuti." });
  const username = String(req.body.username || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const { rows } = await pool.query("SELECT * FROM users WHERE username=$1 AND active", [username]);
  const u = rows[0];
  if (u && !u.password_hash) { fail(ip); return res.status(401).json({ error: "Questo utente non ha ancora una password: chiedi all'admin il link per impostarla" }); }
  if (!u || !(await bcrypt.compare(password, u.password_hash))) { fail(ip); return res.status(401).json({ error: "Utente o password errati" }); }
  loginFails.delete(ip);
  const token = crypto.randomBytes(32).toString("hex");
  await pool.query("INSERT INTO sessions(token,user_id,expires_at) VALUES($1,$2,now()+($3||' days')::interval)", [token, u.id, String(SESSION_DAYS)]);
  await pool.query("DELETE FROM sessions WHERE expires_at<now()");
  setSession(res, token);
  res.json({ ok: true });
}));
// Link di invito / reset: imposta la password con un token monouso
app.post("/api/set-password", wrap(async (req, res) => {
  const ip = req.ip;
  if (tooMany(ip)) return res.status(429).json({ error: "Troppi tentativi. Riprova tra 15 minuti." });
  const token = String((req.body && req.body.token) || ""); const pw = String((req.body && req.body.password) || "");
  if (pw.length < 8) return res.status(400).json({ error: "La password deve avere almeno 8 caratteri" });
  const { rows } = await pool.query("SELECT id FROM users WHERE invite_hash=$1 AND invite_expires>now() AND active", [sha(token)]);
  if (!rows[0]) { fail(ip); return res.status(400).json({ error: "Link non valido o scaduto: chiedine uno nuovo all'admin" }); }
  await pool.query("UPDATE users SET password_hash=$1, invite_hash=NULL, invite_expires=NULL WHERE id=$2", [await bcrypt.hash(pw, 10), rows[0].id]);
  await pool.query("DELETE FROM sessions WHERE user_id=$1", [rows[0].id]);
  const tok = crypto.randomBytes(32).toString("hex");
  await pool.query("INSERT INTO sessions(token,user_id,expires_at) VALUES($1,$2,now()+($3||' days')::interval)", [tok, rows[0].id, String(SESSION_DAYS)]);
  setSession(res, tok);
  res.json({ ok: true });
}));
app.get("/api/invite-info", wrap(async (req, res) => {
  const { rows } = await pool.query("SELECT username,name FROM users WHERE invite_hash=$1 AND invite_expires>now() AND active", [sha(String(req.query.token || ""))]);
  if (!rows[0]) return res.status(404).json({ error: "Link non valido o scaduto" });
  res.json(rows[0]);
}));
app.post("/api/logout", wrap(async (req, res) => {
  const tok = parseCookies(req.headers.cookie).sid;
  if (tok) await pool.query("DELETE FROM sessions WHERE token=$1", [tok]);
  res.setHeader("Set-Cookie", `sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${PROD ? "; Secure" : ""}`);
  res.json({ ok: true });
}));
app.get("/api/me", needUser, wrap(async (req, res) => {
  const { rows } = await pool.query("SELECT profilo FROM users WHERE id=$1", [req.user.id]);
  res.json({ id: "u" + req.user.id, username: req.user.username, name: req.user.name, role: req.user.role, profilo: (rows[0] && rows[0].profilo) || {} });
}));
// Profilo personale: nome, foto (immagine piccola già ridotta dal browser), giorni lavorativi per mese
app.post("/api/me/profilo", needUser, wrap(async (req, res) => {
  const b = req.body || {}; const { rows } = await pool.query("SELECT profilo FROM users WHERE id=$1", [req.user.id]);
  const p = Object.assign({}, (rows[0] && rows[0].profilo) || {});
  if (b.foto !== undefined) { const f = String(b.foto || ""); if (f && (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(f) || f.length > 200000)) return res.status(400).json({ error: "Foto non valida o troppo grande" }); p.foto = f || undefined; }
  // giorni lavorativi e ferie/permessi: il BDR li cambia solo per i mesi non ancora iniziati (vanno comunicati prima); admin sempre
  const adm = isAdminRole(req.user.role);
  const meseOra = new Date().toLocaleString("sv-SE", { timeZone: "Europe/Rome" }).slice(0, 7);
  for (const campo of ["giorni", "ferie"]) if (b[campo] && typeof b[campo] === "object") {
    const g = Object.assign({}, p[campo] || {});
    for (const [k, v] of Object.entries(b[campo])) if (/^\d{4}-\d{2}$/.test(k)) {
      if (!adm && k <= meseOra) continue;
      const n = parseInt(v, 10); if (Number.isFinite(n) && n >= 0 && n <= 31) g[k] = n; else if (v === "" || v == null) delete g[k];
    }
    p[campo] = g;
  }
  if (b.ruolo !== undefined) p.ruolo = String(b.ruolo || "").slice(0, 60) || undefined;
  if (b.tel !== undefined) p.tel = String(b.tel || "").slice(0, 30) || undefined;
  await pool.query("UPDATE users SET profilo=$1 WHERE id=$2", [JSON.stringify(p), req.user.id]);
  if (b.name !== undefined) { const n = String(b.name || "").trim().slice(0, 80); if (n.length < 2) return res.status(400).json({ error: "Scrivi il tuo nome" }); await pool.query("UPDATE users SET name=$1 WHERE id=$2", [n, req.user.id]); }
  res.json({ ok: true, profilo: p });
}));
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

// Squadra: nomi e ruoli di tutti (per filtri e assegnazioni)
app.get("/api/team", needUser, wrap(async (req, res) => {
  const { rows } = await pool.query("SELECT id,name,username,role,active,profilo->'giorni' AS giorni,profilo->'ferie' AS ferie FROM users ORDER BY name");
  res.json(rows.map(r => ({ id: "u" + r.id, name: r.name, username: r.username, role: r.role, active: r.active, giorni: r.giorni || null, ferie: r.ferie || null })));
}));

// Assegna (o libera, con uid null) un gruppo di aziende
// Azienda assegnata a un BDR: i task aperti dell'import e del piano passano a lui, e l'azienda esce dai piani di Oggi degli altri
async function moveCompanyWork(aid, uid, client, camp) {
  const q = client || pool; let n = 0;
  const { rows: it } = await q.query("SELECT id,data FROM docs WHERE col='task' AND NOT deleted AND data->>'aid'=$1 AND COALESCE(data->>'fatto','false')<>'true' AND (id LIKE 'impric\\_%' OR id LIKE 'impaz\\_%' OR id LIKE 'pl\\_%')", [aid]);
  for (const t of it) if (t.data.by !== uid && (!camp || slugC(t.data.campagna) === camp || (camp === "generale" && !t.data.campagna))) { await putDoc("task", t.id, Object.assign({}, t.data, { by: uid }), client); n++; }
  // chi ha ancora un'altra campagna su questa azienda la tiene nel suo piano
  const { rows: altri } = await q.query("SELECT DISTINCT data->>'uid' u FROM docs WHERE col='assegna' AND NOT deleted AND (id=$1 OR id LIKE $2)", [aid, aid + "@%"]);
  const keep = new Set(altri.map(r => r.u));
  const oggi = new Date(Date.now() + 3600e3).toISOString().slice(0, 10);
  const { rows: og } = await q.query("SELECT id,data FROM docs WHERE col='oggi' AND NOT deleted AND data->'aziende' ? $1 AND data->>'day' >= $2 AND data->>'uid' <> $3", [aid, oggi, uid]);
  for (const o of og) { if (keep.has(o.data.uid)) continue; await putDoc("oggi", o.id, Object.assign({}, o.data, { aziende: (o.data.aziende || []).filter(x => x !== aid) }), client); n++; }
  return n;
}
// una tantum: sistema le aziende già riassegnate prima di questa regola
async function fixRiassegnate(key = "fix_riassegnate_20261204") {
  if ((await pool.query("SELECT 1 FROM meta WHERE key=$1", [key])).rows[0]) return;
  const { rows } = await pool.query("SELECT id,data->>'uid' uid FROM docs WHERE col='assegna' AND NOT deleted AND COALESCE(data->>'uid','')<>''");
  const fixed = [];
  for (const r of rows) { const n = await moveCompanyWork(baseOf(r.id), r.uid, null); if (n) fixed.push(r.id); }
  await pool.query("INSERT INTO meta(key,value) VALUES($1,$2)", [key, JSON.stringify({ at: new Date().toISOString(), fixed })]);
  console.log("aziende riassegnate sistemate: " + fixed.join(", "));
}
// assegnazione di un'azienda: si AGGIUNGE la vista <campagna>:<BDR> (id assegna/<aid>@<campagna>:<uid>), non si toglie a nessuno.
// Si toglie solo su richiesta: rimuovi=true con il BDR, oppure "rendi libera" (uid vuoto) per tutta la campagna.
async function assignMany(aids, uid, by, client, plan) {
  const campagna = String((plan && plan.campagna) || "Generale").slice(0, 60); const camp = slugC(campagna);
  const rimuovi = !!(plan && plan.rimuovi), sposta = !!(plan && plan.sposta); const p = Object.assign({}, plan || {}); delete p.rimuovi; delete p.sposta;
  const del = (q, v) => client.query("UPDATE docs SET deleted=true, data='{}'::jsonb, seq=nextval('docs_seq'), updated_at=now() WHERE col='assegna' AND NOT deleted AND " + q, v);
  for (const aid of aids) {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(aid)) continue;
    if (uid && rimuovi) await del("id=$1", [aid + "@" + camp + ":" + uid]);
    else if (uid && sposta) { // sposta: la vista di questa campagna passa solo a uid (tolta agli altri BDR), e con lei i task aperti dell'azienda
      await del("id LIKE $1 AND id<>$2", [aid + "@" + camp + ":%", aid + "@" + camp + ":" + uid]);
      await putDoc("assegna", aid + "@" + camp + ":" + uid, Object.assign({ uid, at: new Date().toISOString(), by }, p, { aid, camp: camp + ":" + uid, campagna }), client);
      await moveCompanyWork(aid, uid, client, camp);
    }
    else if (uid) await putDoc("assegna", aid + "@" + camp + ":" + uid, Object.assign({ uid, at: new Date().toISOString(), by }, p, { aid, camp: camp + ":" + uid, campagna }), client);
    else await del("(id=$1 OR id LIKE $2)", [aid + "@" + camp, aid + "@" + camp + ":%"]);
  }
}
// Crea (o ritrova per nome) l'azienda e il contatto di una demo/no show arrivata da Attio, e la assegna al BDR sulla campagna.
// Usata dal bridge: i no show arrivano spesso da liste non importate in Ponte.
async function ensureAzContatto({ nome, web, cit, persona, uid, campagna, by, fonte }) {
  const s = (v, n) => String(v || "").trim().slice(0, n || 200);
  const nomeAz = s(nome, 160); if (!nomeAz) return null;
  const P = persona || {}; const em = s(P.email, 160).toLowerCase();
  const parts = s(P.nome, 160).split(/\s+/).filter(Boolean);
  const c0 = { n: parts[0] || "", c: parts.slice(1).join(" "), t: s(P.ruolo), tel: s(P.tel, 40), em };
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("LOCK TABLE docs IN SHARE ROW EXCLUSIVE MODE");
    const { rows: blocks } = await client.query("SELECT id,data FROM docs WHERE col='contatti' AND NOT deleted ORDER BY id");
    let maxC = 0, maxA = 0, aid = null, cidHit = null, segn = null;
    const dom = s(web, 300).toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
    for (const bl of blocks) for (const x of (bl.data.items || [])) {
      maxC = Math.max(maxC, parseInt(String(x.id).replace(/\D/g, ""), 10) || 0); maxA = Math.max(maxA, parseInt(String(x.aid || "").replace(/\D/g, ""), 10) || 0);
      const xd = String(x.web || "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
      if (!aid && (String(x.az || "").trim().toLowerCase() === nomeAz.toLowerCase() || (dom && xd === dom))) aid = x.aid;
    }
    if (aid) for (const bl of blocks) for (const x of (bl.data.items || [])) if (x.aid === aid) { if (x.segnaposto) segn = { bl, x }; if ((em && String(x.em || "").toLowerCase() === em) || (c0.n && x.n === c0.n && x.c === c0.c)) cidHit = x.id; }
    const nuovaAz = !aid; if (!aid) aid = "a" + String(maxA + 1).padStart(4, "0");
    const now = new Date().toISOString(); let cid = cidHit;
    const hasC = !!(c0.n || c0.c || c0.em);
    if (!cid && (hasC || nuovaAz)) {
      const item = Object.assign({}, hasC ? c0 : {}, { az: nomeAz, reg: "Altro", web: web ? (/^https?:/i.test(web) ? web : "https://" + web) : "", cit: s(cit) }, { aid, id: "c" + String(maxC + 1).padStart(4, "0"), nuovo: true, da: by || null, creato: now, fonte: fonte || "attio" }, hasC ? {} : { segnaposto: true });
      for (const k of Object.keys(item)) if (item[k] === "") delete item[k];
      if (segn && hasC) { Object.assign(segn.x, item, { id: segn.x.id }); delete segn.x.segnaposto; await putDoc("contatti", segn.bl.id, { items: segn.bl.data.items, n: segn.bl.data.items.length }, client); cid = segn.x.id; }
      else { const last = blocks[blocks.length - 1];
        if (last && (last.data.items || []).length < 100) { const items = (last.data.items || []).concat([item]); await putDoc("contatti", last.id, { items, n: items.length }, client); }
        else await putDoc("contatti", "b" + String(blocks.length).padStart(2, "0"), { items: [item], n: 1 }, client);
        cid = hasC ? item.id : null; }
    }
    if (uid) await assignMany([aid], uid, by || "attio", client, { campagna: s(campagna, 60) || "Generale" });
    await client.query("COMMIT");
    return { aid, cid, nuovaAz };
  } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; } finally { client.release(); }
}
async function validUid(uid) {
  if (!uid) return true;
  const id = parseInt(String(uid).replace(/^u/, ""), 10);
  const { rows } = await pool.query("SELECT 1 FROM users WHERE id=$1 AND active", [id]);
  return !!rows[0];
}
app.post("/api/assign", needAdmin, wrap(async (req, res) => {
  const aids = Array.isArray(req.body && req.body.aids) ? req.body.aids.slice(0, 5000) : [];
  const uid = (req.body && req.body.uid) || null;
  if (!aids.length) return res.status(400).json({ error: "Nessuna azienda selezionata" });
  if (!(await validUid(uid))) return res.status(400).json({ error: "Utente non valido" });
  const client = await pool.connect();
  const campagna = String((req.body && req.body.campagna) || "Generale").slice(0, 60);
  try { await client.query("BEGIN"); await assignMany(aids, uid, "u" + req.user.id, client, { campagna, rimuovi: !!(req.body && req.body.rimuovi), sposta: !!(req.body && req.body.sposta) }); await client.query("COMMIT"); }
  catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  res.json({ ok: true, n: aids.length });
}));

// Sposta aziende da un BDR ad altri (utente 2026-12-22): {from, campagna, to:[uid...], residue:true, prova:true}
// residue = solo aziende mai lavorate in quella vista. Con più destinatari si alternano (metà e metà).
app.post("/api/admin/sposta-aziende", needAdmin, wrap(async (req, res) => {
  const B = req.body || {}; const from = String(B.from || ""); const to = (Array.isArray(B.to) ? B.to : []).map(String).filter(u => u && u !== from);
  if (!from || !to.length) return res.status(400).json({ error: "Scegli da chi e a chi" });
  for (const u of to) if (!(await validUid(u))) return res.status(400).json({ error: "Utente non valido" });
  const campagna = String(B.campagna || "").slice(0, 60); const camp = campagna ? slugC(campagna) : "";
  const { rows: as } = await pool.query("SELECT id, data->>'campagna' campagna FROM docs WHERE col='assegna' AND NOT deleted AND data->>'uid'=$1", [from]);
  let lista = as.map(r => ({ aid: r.id.split("@")[0], slot: r.id.split("@")[1] || "", campagna: r.campagna || "Generale" })).filter(r => !camp || r.slot.split(":")[0] === camp);
  if (B.residue) {
    const { rows: az } = await pool.query("SELECT id FROM docs WHERE col='aziende' AND NOT deleted AND id LIKE '%@%' AND jsonb_array_length(COALESCE(data->'storico','[]'::jsonb)) > 0");
    const { rows: st } = await pool.query("SELECT data->>'aid' aid, split_part(id,'@',2) slot FROM docs WHERE col='stato' AND NOT deleted AND jsonb_array_length(COALESCE(data->'storico','[]'::jsonb)) > 0");
    const lav = new Set(az.map(r => r.id).concat(st.map(r => r.aid + "@" + r.slot)));
    lista = lista.filter(r => !lav.has(r.aid + "@" + r.slot));
  }
  lista.sort((a, b) => a.aid.localeCompare(b.aid, undefined, { numeric: true }));
  const per = {}; to.forEach(u => per[u] = 0);
  const gruppi = {}; lista.forEach((r, i) => { const u = to[i % to.length]; per[u]++; const k = u + "|" + r.campagna; (gruppi[k] = gruppi[k] || []).push(r.aid); });
  if (!B.prova && lista.length) {
    const client = await pool.connect();
    try { await client.query("BEGIN"); for (const k of Object.keys(gruppi)) { const [u, c] = [k.split("|")[0], k.slice(k.indexOf("|") + 1)]; await assignMany(gruppi[k], u, "u" + req.user.id, client, { campagna: c }); await assignMany(gruppi[k], from, "u" + req.user.id, client, { campagna: c, rimuovi: true }); const { rows: tk } = await client.query("SELECT id,data FROM docs WHERE col='task' AND NOT deleted AND data->>'by'=$1 AND data->>'aid' = ANY($2) AND COALESCE(data->>'fatto','false')<>'true'", [from, gruppi[k]]); for (const t of tk) if (!t.data.campagna || slugC(t.data.campagna) === slugC(c)) await putDoc("task", t.id, Object.assign({}, t.data, { by: u, byPrima: from }), client); } await client.query("COMMIT"); }
    catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  }
  res.json({ ok: true, prova: !!B.prova, n: lista.length, per });
}));

// ---------- gestione utenti (admin) ----------
app.get("/api/users", needAdmin, wrap(async (req, res) => {
  const { rows } = await pool.query("SELECT id,username,name,role,attio_email,active,created_at,(password_hash IS NOT NULL) AS has_password,(invite_expires>now()) AS invite_open FROM users ORDER BY CASE role WHEN 'superadmin' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, name");
  res.json(rows);
}));
app.post("/api/users", needAdmin, wrap(async (req, res) => {
  const b = req.body || {};
  const username = String(b.username || "").trim().toLowerCase();
  if (!VALID_USERNAME.test(username)) return res.status(400).json({ error: "Usa un'email o un nome utente senza spazi" });
  if (b.password && String(b.password).length < 8) return res.status(400).json({ error: "La password deve avere almeno 8 caratteri" });
  const role = ROLES.includes(b.role) ? b.role : "sdr";
  if (role === "superadmin" && req.user.role !== "superadmin") return res.status(403).json({ error: "Solo un super admin può creare super admin" });
  try {
    await pool.query("INSERT INTO users(username,name,password_hash,role,attio_email) VALUES($1,$2,$3,$4,$5)",
      [username, String(b.name || nameFromEmail(username)).slice(0, 80), b.password ? await bcrypt.hash(String(b.password), 10) : null, role,
       b.attio_email ? String(b.attio_email).trim() : (username.includes("@") ? username : null)]);
  } catch (e) { if (e.code === "23505") return res.status(400).json({ error: "Utente già esistente" }); throw e; }
  res.json({ ok: true });
}));
app.patch("/api/users/:id", needAdmin, wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10); const b = req.body || {};
  const { rows: tr } = await pool.query("SELECT role FROM users WHERE id=$1", [id]);
  if (!tr[0]) return res.status(404).json({ error: "Utente non trovato" });
  if ((tr[0].role === "superadmin" || b.role === "superadmin") && req.user.role !== "superadmin") return res.status(403).json({ error: "Solo un super admin può modificare un super admin" });
  if (id === req.user.id && (b.active === false || (b.role && b.role !== req.user.role))) return res.status(400).json({ error: "Non puoi disattivare o cambiare ruolo a te stesso" });
  if (b.username != null) {
    const un = String(b.username).trim().toLowerCase();
    if (!VALID_USERNAME.test(un)) return res.status(400).json({ error: "Usa un'email o un nome utente senza spazi" });
    try { await pool.query("UPDATE users SET username=$1 WHERE id=$2", [un, id]); } catch (e) { if (e.code === "23505") return res.status(400).json({ error: "Utente già esistente" }); throw e; }
  }
  if (b.name != null) await pool.query("UPDATE users SET name=$1 WHERE id=$2", [String(b.name).slice(0, 80), id]);
  if (b.role && ROLES.includes(b.role)) await pool.query("UPDATE users SET role=$1 WHERE id=$2", [b.role, id]);
  if (b.attio_email !== undefined) await pool.query("UPDATE users SET attio_email=$1 WHERE id=$2", [b.attio_email ? String(b.attio_email).trim() : null, id]);
  // admin: giorni lavorativi e ferie/permessi di un BDR, per qualsiasi mese
  if ((b.giorni && typeof b.giorni === "object") || (b.ferie && typeof b.ferie === "object")) {
    const { rows: pr } = await pool.query("SELECT profilo FROM users WHERE id=$1", [id]);
    const p = Object.assign({}, (pr[0] && pr[0].profilo) || {});
    for (const campo of ["giorni", "ferie"]) if (b[campo] && typeof b[campo] === "object") {
      const g = Object.assign({}, p[campo] || {});
      for (const [k, v] of Object.entries(b[campo])) if (/^\d{4}-\d{2}$/.test(k)) { const n = parseInt(v, 10); if (v !== "" && v != null && Number.isFinite(n) && n >= 0 && n <= 31) g[k] = n; else delete g[k]; }
      p[campo] = g;
    }
    await pool.query("UPDATE users SET profilo=$1 WHERE id=$2", [JSON.stringify(p), id]);
  }
  if (b.active !== undefined) { await pool.query("UPDATE users SET active=$1 WHERE id=$2", [!!b.active, id]); if (!b.active) await pool.query("DELETE FROM sessions WHERE user_id=$1", [id]); }
  if (b.password) {
    if (String(b.password).length < 8) return res.status(400).json({ error: "La password deve avere almeno 8 caratteri" });
    await pool.query("UPDATE users SET password_hash=$1 WHERE id=$2", [await bcrypt.hash(String(b.password), 10), id]);
    await pool.query("DELETE FROM sessions WHERE user_id=$1", [id]);
  }
  res.json({ ok: true });
}));

// Link per impostare la password (valido 7 giorni, monouso)
app.post("/api/users/:id/invite", needAdmin, wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const { rows } = await pool.query("SELECT role FROM users WHERE id=$1", [id]);
  if (!rows[0]) return res.status(404).json({ error: "Utente non trovato" });
  if (rows[0].role === "superadmin" && req.user.role !== "superadmin") return res.status(403).json({ error: "Solo un super admin" });
  const token = crypto.randomBytes(24).toString("base64url");
  await pool.query("UPDATE users SET invite_hash=$1, invite_expires=now()+interval '7 days' WHERE id=$2", [sha(token), id]);
  const base = process.env.PUBLIC_URL || (req.protocol + "://" + req.get("host"));
  res.json({ url: base.replace(/\/$/, "") + "/imposta-password#" + token });
}));

// ---------- dati ----------
// Sincronizzazione: tutti i documenti cambiati dopo `since`
// versione dell'app: cambia a ogni deploy, le pagine aperte si ricaricano da sole
const APP_VER = require("crypto").createHash("md5").update(["index.html", "shim.js"].map(f => { try { return require("fs").readFileSync(path.join(__dirname, "public", f)); } catch (e) { return ""; } }).join("|")).digest("hex").slice(0, 12);
app.get("/api/sync", needUser, wrap(async (req, res) => {
  const since = parseInt(req.query.since, 10) || 0;
  const { rows } = await pool.query(
    `SELECT col,id,data,deleted,seq FROM docs WHERE seq>$1 ${since === 0 ? "AND NOT deleted" : ""} ORDER BY seq LIMIT 20000`, [since]);
  const max = rows.length ? rows[rows.length - 1].seq : since;
  res.json({ ver: APP_VER, seq: Number(max), docs: rows.map(r => ({ col: r.col, id: r.id, data: r.data, deleted: r.deleted })) });
}));

function canWrite(req, col) {
  const need = COLLECTIONS[col];
  if (!need) return false;
  return need === "user" || isAdminRole(req.user.role);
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
      // I BDR non possono cambiare la lista del giorno di un collega
      if (col === "oggi" && !isAdminRole(req.user.role) && next.uid && next.uid !== "u" + req.user.id) { await client.query("ROLLBACK"); return { status: 403 }; }
      await putDoc(col, id, next, client);
    }
    await client.query("COMMIT");
    isTestDoc(col, id).then(t => { if (!t) return attio.onWrite({ col, id, prev, next, user: req.user }); }).catch(e => console.error("attio enqueue", e.message));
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
// ---------- Blacklist dei numeri (scelta utente 2026-12-10) ----------
// blacklist/<chiave numero> {tel, motivo, nota, by, at, cid, aid, nome, az, attivo}. Aggiunge chiunque (BDR compresi), toglie solo l'admin.
const BL_MOTIVI = { noncontattare: "Ha chiesto di non essere più chiamato", errato: "Numero errato o inesistente", privato: "Numero personale o privato", nontarget: "Non pertinente / fuori target", altro: "Altro" };
function blKey(v) { let d = String(v || "").replace(/\D/g, ""); if (d.startsWith("0039")) d = d.slice(4); else if (d.startsWith("39") && d.length > 10) d = d.slice(2); return d.length >= 6 ? d.slice(-9) : ""; }
app.post("/api/blacklist", needUser, wrap(async (req, res) => {
  const b = req.body || {}; const s = (v, n) => String(v || "").trim().slice(0, n);
  const k = blKey(b.tel); if (!k) return res.status(400).json({ error: "Numero non valido" });
  const motivo = BL_MOTIVI[b.motivo] ? b.motivo : ""; if (!motivo) return res.status(400).json({ error: "Scegli il motivo" });
  const nota = s(b.nota, 1000); if (motivo === "altro" && !nota) return res.status(400).json({ error: "Con \"Altro\" scrivi il motivo nella nota" });
  const { rows } = await pool.query("SELECT data FROM docs WHERE col='blacklist' AND id=$1 AND NOT deleted", [k]);
  const prev = rows[0] ? rows[0].data : null;
  if (prev && prev.attivo !== false) return res.json({ ok: true, gia: true, doc: prev });
  const doc = { tel: s(b.tel, 40), motivo, nota, by: "u" + req.user.id, at: new Date().toISOString(), cid: s(b.cid, 60) || null, aid: s(b.aid, 60) || null, nome: s(b.nome, 160), az: s(b.az, 160), attivo: true, storia: ((prev && prev.storia) || []).concat(prev ? [{ tolto: prev.toltoAt, da: prev.toltoDa, motivo: prev.motivo }] : []).slice(-10) };
  await putDoc("blacklist", k, doc);
  res.json({ ok: true, doc });
}));
app.post("/api/blacklist/:k/togli", needUser, needAdmin, wrap(async (req, res) => {
  const k = String(req.params.k);
  const { rows } = await pool.query("SELECT data FROM docs WHERE col='blacklist' AND id=$1 AND NOT deleted", [k]);
  if (!rows[0]) return res.status(404).json({ error: "Numero non trovato" });
  await putDoc("blacklist", k, Object.assign({}, rows[0].data, { attivo: false, toltoAt: new Date().toISOString(), toltoDa: "u" + req.user.id, toltoNota: String((req.body || {}).nota || "").slice(0, 500) }));
  res.json({ ok: true });
}));

// Nuovo contatto trovato al telefono: lo aggiunge all'azienda (anche i BDR)
app.post("/api/contacts", needUser, wrap(async (req, res) => {
  const b = req.body || {}; const aid = String(b.aid || "");
  const s = v => String(v || "").trim().slice(0, 200);
  const c = { n: s(b.n), c: s(b.c), t: s(b.t), tel: s(b.tel), em: s(b.em), li: s(b.li) };
  if (c.em && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.em)) return res.status(400).json({ error: "Email non valida" });
  if (!c.n && !c.c) return res.status(400).json({ error: "Scrivi almeno nome o cognome" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("LOCK TABLE docs IN SHARE ROW EXCLUSIVE MODE");
    const { rows: blocks } = await client.query("SELECT id,data FROM docs WHERE col='contatti' AND NOT deleted ORDER BY id");
    let maxC = 0, base = null;
    for (const bl of blocks) for (const x of (bl.data.items || [])) { maxC = Math.max(maxC, parseInt(String(x.id).replace(/\D/g, ""), 10) || 0); if (x.aid === aid && !base) base = x; }
    if (!base) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Azienda non trovata" }); }
    for (const k of ["az", "set", "web", "lia", "cit", "ind", "reg", "dip"]) if (base[k] != null && base[k] !== "") c[k] = base[k];
    c.aid = aid; c.id = "c" + String(maxC + 1).padStart(4, "0"); c.nuovo = true; c.da = "u" + req.user.id; c.creato = new Date().toISOString();
    for (const k of Object.keys(c)) if (c[k] === "") delete c[k];
    const last = blocks[blocks.length - 1];
    if (last && (last.data.items || []).length < 100) { const items = (last.data.items || []).concat([c]); await putDoc("contatti", last.id, { items, n: items.length }, client); }
    else await putDoc("contatti", "b" + String(blocks.length).padStart(2, "0"), { items: [c], n: 1 }, client);
    await client.query("COMMIT");
    res.json({ ok: true, contact: c });
  } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; } finally { client.release(); }
}));

// Contatto aziendale (richiesta utente 2026-12-09): per ogni azienda col fisso c'è un contatto "Contatto aziendale"
// con quel numero, così il fisso si lavora come un contatto (esiti, note, task). Se il fisso cambia, il numero si aggiorna.
// Prima volta: backup dei blocchi contatti in docs_backup_fisso_20261209.
const telNorm = v => String(v || "").replace(/\D/g, "").replace(/^(0039|39)(?=\d{8,})/, "");
let fissoBusy = false;
async function syncFissoContatti() {
  if (fissoBusy) return; fissoBusy = true;
  const client = await pool.connect();
  try {
    const { rows: az } = await client.query("SELECT id,data->>'fisso' AS f FROM docs WHERE col='aziende' AND NOT deleted AND id NOT LIKE '%@%' AND COALESCE(data->>'fisso','')<>''");
    if (!az.length) return;
    await client.query("BEGIN");
    await client.query("LOCK TABLE docs IN SHARE ROW EXCLUSIVE MODE");
    const { rows: blocks } = await client.query("SELECT id,data FROM docs WHERE col='contatti' AND NOT deleted ORDER BY id");
    const byAid = new Map(); let maxC = 0;
    for (const bl of blocks) for (const x of (bl.data.items || [])) { maxC = Math.max(maxC, parseInt(String(x.id).replace(/\D/g, ""), 10) || 0); if (!byAid.has(x.aid)) byAid.set(x.aid, []); byAid.get(x.aid).push({ x, bl }); }
    const add = [], changed = new Set();
    for (const r of az) {
      const L = byAid.get(r.id); if (!L || !L.length) continue; // azienda senza contatti in Ponte
      const f = String(r.f).slice(0, 40), fn = telNorm(f); if (fn.length < 6) continue;
      const own = L.find(o => o.x.fissoAz);
      if (own) { if (telNorm(own.x.tel) !== fn) { own.x.tel = f; changed.add(own.bl.id); } continue; }
      if (L.some(o => !o.x.segnaposto && telNorm(o.x.tel) === fn)) continue; // un contatto ha già quel numero
      const base = (L.find(o => !o.x.segnaposto) || L[0]).x; const c = { n: "Contatto aziendale", t: "Telefono fisso (centralino)", tel: f, fissoAz: true };
      for (const k of ["az", "set", "web", "lia", "cit", "ind", "reg", "dip", "ax"]) if (base[k] != null && base[k] !== "") c[k] = base[k];
      c.aid = r.id; c.id = "c" + String(++maxC).padStart(4, "0"); c.creato = new Date().toISOString(); c.fonte = "fisso";
      add.push(c);
    }
    if (!add.length && !changed.size) { await client.query("ROLLBACK"); return; }
    const { rows: m } = await client.query("SELECT 1 FROM meta WHERE key='fix_fisso_backup_20261209'");
    if (!m.length) {
      await client.query("CREATE TABLE IF NOT EXISTS docs_backup_fisso_20261209 AS SELECT * FROM docs WHERE false");
      await client.query("INSERT INTO docs_backup_fisso_20261209 SELECT * FROM docs WHERE col IN ('contatti','aziende') AND NOT deleted");
      await client.query("INSERT INTO meta(key,value) VALUES('fix_fisso_backup_20261209',$1)", [new Date().toISOString()]);
    }
    for (const bl of blocks) if (changed.has(bl.id)) await putDoc("contatti", bl.id, { items: bl.data.items, n: bl.data.items.length }, client);
    let last = blocks[blocks.length - 1], nb = blocks.length;
    let items = last && !changed.has(last.id) ? (last.data.items || []).slice() : (last ? last.data.items.slice() : []);
    let lastId = last ? last.id : null;
    for (const c of add) {
      if (!lastId || items.length >= 100) { if (lastId) await putDoc("contatti", lastId, { items, n: items.length }, client); lastId = "b" + String(nb++).padStart(2, "0"); items = []; }
      items.push(c);
    }
    if (lastId) await putDoc("contatti", lastId, { items, n: items.length }, client);
    await client.query("COMMIT");
    console.log("syncFissoContatti: aggiunti", add.length, "aggiornati", changed.size);
    await pool.query("INSERT INTO meta(key,value) VALUES('fisso_sync',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify({ at: new Date().toISOString(), aggiunti: add.length, aggiornati: changed.size })]).catch(() => {});
  } catch (e) { await client.query("ROLLBACK").catch(() => {}); console.error("syncFissoContatti", e.message); await pool.query("INSERT INTO meta(key,value) VALUES('fisso_sync',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify({ at: new Date().toISOString(), errore: e.message })]).catch(() => {}); }
  finally { client.release(); fissoBusy = false; }
}
setInterval(() => syncFissoContatti(), 2 * 60000);
setTimeout(() => syncFissoContatti(), 20000);

// Nuova azienda a mano (BDR e admin). Le aziende vivono nei contatti: se non c'è un primo contatto
// si salva un segnaposto nascosto che porta i dati dell'azienda.
// Esito automatico (scelta utente 2026-12-06): chiamata dal telefono a un contatto, uscente, sotto i 10 secondi,
// senza esito dello stesso BDR entro 15 minuti → evento "Non risponde / segreteria" con nota automatica e durata.
const AUTO_NR_MAX = 10, AUTO_NR_WAIT = 15 * 60000;
async function autoEsiti() {
  await pool.query("ALTER TABLE calllog ADD COLUMN IF NOT EXISTS auto_done BOOLEAN");
  const now = Date.now();
  const { rows } = await pool.query("SELECT user_id, ts::bigint ts, dur, cid, aid FROM calllog WHERE tipo=2 AND cid IS NOT NULL AND dur<$1 AND auto_done IS NULL AND ts BETWEEN $2 AND $3 ORDER BY ts", [AUTO_NR_MAX, now - 86400000 * 2, now - AUTO_NR_WAIT]);
  for (const r of rows) {
    try {
      const ts = Number(r.ts), uid = "u" + r.user_id;
      const { rows: st } = await pool.query("SELECT id,data FROM docs WHERE col='stato' AND NOT deleted AND (id=$1 OR id LIKE $2) ORDER BY updated_at DESC", [r.cid, r.cid + "@%"]);
      const esitato = st.some(d => (d.data.storico || []).some(e => e.tipo === "chiamata" && (!e.by || e.by === uid) && Math.abs(Date.parse(e.at) - ts) < 30 * 60000));
      if (!esitato) {
        let id = st[0] && st[0].id, prev = st[0] ? st[0].data : null;
        if (!id) { const { rows: as } = await pool.query("SELECT id FROM docs WHERE col='assegna' AND NOT deleted AND id LIKE $1 ORDER BY updated_at DESC LIMIT 1", [r.aid + "@%"]); id = r.cid + "@" + (as[0] ? String(as[0].id).split("@")[1].split(":")[0] : "generale"); }
        prev = prev || { cid: r.cid, aid: r.aid, camp: id.split("@")[1], storico: [], esito: "", tentativi: 0, ultimo: "", by: null, richiamo: "", noCamp: {}, soppresso: false };
        const at = new Date(ts).toISOString(), mm = Math.floor(r.dur / 60) + ":" + String(r.dur % 60).padStart(2, "0");
        const ev = { at, by: uid, tipo: "chiamata", esito: "nr", auto: true, dur: r.dur, nota: "Esito automatico: chiamata di " + mm + " senza esito (segreteria o nessuna risposta)." };
        const storico = (prev.storico || []).concat([ev]).sort((a, b) => String(a.at).localeCompare(String(b.at)));
        const doc = Object.assign({}, prev, { storico, tentativi: (prev.tentativi || 0) + 1 });
        if (!prev.esito) doc.esito = "nr";
        if (!prev.ultimo || prev.ultimo < at) { doc.ultimo = at; doc.by = uid; }
        await putDoc("stato", id, doc);
      }
      await pool.query("UPDATE calllog SET auto_done=true WHERE user_id=$1 AND ts=$2 AND cid=$3", [r.user_id, r.ts, r.cid]);
    } catch (e) { console.error("autoEsiti", e.message); }
  }
}
setInterval(() => autoEsiti().catch(e => console.error("autoEsiti", e.message)), 5 * 60000);
setTimeout(() => autoEsiti().catch(e => console.error("autoEsiti", e.message)), 30000);
// dati di test (contatti con test:true): non vanno su Attio
let testCache = { at: 0, ids: new Set() };
async function testIds() {
  if (Date.now() - testCache.at < 60000) return testCache.ids;
  const { rows } = await pool.query("SELECT data FROM docs WHERE col='contatti' AND NOT deleted");
  const ids = new Set(); for (const r of rows) for (const x of (r.data.items || [])) if (x.test) { ids.add(x.id); ids.add(x.aid); }
  testCache = { at: Date.now(), ids }; return ids;
}
async function isTestDoc(col, id) { if (col !== "stato" && col !== "aziende") return false; return (await testIds()).has(String(id).split("@")[0]); }
// Admin: 5 aziende di test con 3 contatti ciascuna, assegnate a chi le crea per oggi (per provare Workflow e piano)
app.post("/api/admin/dati-test", needAdmin, wrap(async (req, res) => {
  const tel = String((req.body && req.body.tel) || "").replace(/[^\d+]/g, "");
  if (tel.replace(/\D/g, "").length < 8) return res.status(400).json({ error: "Scrivi un numero di cellulare valido" });
  const AZ = [["Test Alfa srl", "Palermo"], ["Test Beta spa", "Catania"], ["Test Gamma srl", "Cagliari"], ["Test Delta srl", "Messina"], ["Test Epsilon srl", "Sassari"]];
  const P = [["Marco", "Prova", "Marketing Manager"], ["Giulia", "Esempio", "Responsabile Comunicazione"], ["Luca", "Demo", "Direttore Commerciale"]];
  const client = await pool.connect(); const now = new Date().toISOString(); const uid = "u" + req.user.id; const made = [];
  try {
    await client.query("BEGIN");
    await client.query("LOCK TABLE docs IN SHARE ROW EXCLUSIVE MODE");
    const { rows: blocks } = await client.query("SELECT id,data FROM docs WHERE col='contatti' AND NOT deleted ORDER BY id");
    let maxC = 0, maxA = 0; const nomi = new Set();
    for (const bl of blocks) for (const x of (bl.data.items || [])) { maxC = Math.max(maxC, parseInt(String(x.id).replace(/\D/g, ""), 10) || 0); maxA = Math.max(maxA, parseInt(String(x.aid || "").replace(/\D/g, ""), 10) || 0); nomi.add(String(x.az || "").toLowerCase()); }
    const items = [];
    for (const [nome, cit] of AZ) {
      const az = "[TEST] " + nome; if (nomi.has(az.toLowerCase())) continue;
      const aid = "a" + String(++maxA).padStart(4, "0"); made.push(aid);
      for (const [n, c, t] of P) items.push({ id: "c" + String(++maxC).padStart(4, "0"), aid, az, n, c, t, tel, em: (n + "." + c).toLowerCase() + "@example.com", set: "Test", cit, reg: cit === "Cagliari" || cit === "Sassari" ? "Sardegna" : "Sicilia", nuovo: true, test: true, da: uid, creato: now, fonte: "test" });
    }
    if (items.length) await putDoc("contatti", "a00test", { items, n: items.length, test: true }, client);
    await assignMany(made, uid, uid, client, { campagna: "Generale", giorno: new Date().toLocaleString("sv-SE", { timeZone: "Europe/Rome" }).slice(0, 10) });
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  testCache.at = 0;
  res.json({ ok: true, aziende: made.length });
}));
app.post("/api/aziende/new", needUser, wrap(async (req, res) => {
  const b = req.body || {}; const s = (v, n) => String(v || "").trim().slice(0, n || 200);
  const nomeAz = s(b.nome, 160); if (!nomeAz) return res.status(400).json({ error: "Scrivi il nome dell'azienda" });
  const az = { az: nomeAz, set: s(b.set), cit: s(b.cit), reg: ["Sicilia", "Sardegna"].includes(b.reg) ? b.reg : "Altro", web: s(b.web, 300), lia: s(b.lia, 300) };
  const dip = parseInt(String(b.dip || "").replace(/\D/g, ""), 10); if (Number.isFinite(dip)) az.dip = dip;
  const c0 = { n: s(b.n), c: s(b.c), t: s(b.t), tel: s(b.tel), em: s(b.em), li: s(b.li, 300) };
  if (c0.em && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c0.em)) return res.status(400).json({ error: "Email non valida" });
  let uid = b.uid ? String(b.uid) : null;
  if (uid && !isAdminRole(req.user.role) && uid !== "u" + req.user.id) return res.status(403).json({ error: "Puoi assegnare l'azienda solo a te" });
  if (uid && !(await validUid(uid))) return res.status(400).json({ error: "Utente non valido" });
  const fisso = s(b.fisso, 40);
  if (b.piva && !isAdminRole(req.user.role)) return res.status(403).json({ error: "Le aziende nuove dall'Arricchitore le inserisce solo l'admin" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("LOCK TABLE docs IN SHARE ROW EXCLUSIVE MODE");
    const { rows: blocks } = await client.query("SELECT id,data FROM docs WHERE col='contatti' AND NOT deleted ORDER BY id");
    let maxC = 0, maxA = 0;
    for (const bl of blocks) for (const x of (bl.data.items || [])) {
      maxC = Math.max(maxC, parseInt(String(x.id).replace(/\D/g, ""), 10) || 0); maxA = Math.max(maxA, parseInt(String(x.aid || "").replace(/\D/g, ""), 10) || 0);
      if (String(x.az || "").trim().toLowerCase() === nomeAz.toLowerCase()) { await client.query("ROLLBACK"); return res.status(409).json({ error: "Esiste già un'azienda con questo nome", aid: x.aid }); }
    }
    const aid = "a" + String(maxA + 1).padStart(4, "0"); const now = new Date().toISOString();
    const hasC = !!(c0.n || c0.c);
    const item = Object.assign({}, hasC ? c0 : {}, az, { aid, id: "c" + String(maxC + 1).padStart(4, "0"), nuovo: true, da: "u" + req.user.id, creato: now, fonte: "manuale" }, hasC ? {} : { segnaposto: true });
    for (const k of Object.keys(item)) if (item[k] === "") delete item[k];
    const last = blocks[blocks.length - 1];
    if (last && (last.data.items || []).length < 100) { const items = (last.data.items || []).concat([item]); await putDoc("contatti", last.id, { items, n: items.length }, client); }
    else await putDoc("contatti", "b" + String(blocks.length).padStart(2, "0"), { items: [item], n: 1 }, client);
    const piva = (String(b.piva || "").replace(/\s/g, "").toUpperCase().match(/^(IT)?\d{11}$/) || [""])[0];
    if (fisso || piva) await putDoc("aziende", aid, Object.assign({ aid, storico: [], esito: "", chiamate: 0, ultimo: "", by: null }, fisso ? { fisso } : {}, piva ? { tm: Object.assign({}, ((tmCache.get(piva.replace(/^(?!IT)/, "IT")) || {}).tm) || {}, { piva: piva.replace(/^(?!IT)/, "IT"), at: new Date().toISOString(), by: "u" + req.user.id, da: "ricerca" }) } : {}), client);
    if (uid) await assignMany([aid], uid, "u" + req.user.id, client, { campagna: s(b.campagna, 60) || "Generale" });
    await client.query("COMMIT");
    if (piva) logExt("Arricchitore", "Nuova azienda inserita", 0, true, { aid, rif: nomeAz + " · P.IVA " + piva });
    res.json({ ok: true, aid, cid: hasC ? item.id : null });
  } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; } finally { client.release(); }
}));

// Modifica anagrafica (BDR e admin): dati del contatto (cid) o dell'azienda (aid, su tutti i suoi contatti),
// più campi personalizzati: x = { "Etichetta": "valore" } (contatto) / ax (azienda). Un valore vuoto cancella il dato.
const EDIT_C = ["n", "c", "t", "sen", "dep", "tel", "em", "li"];
const EDIT_A = ["az", "set", "dip", "web", "lia", "cit", "ind", "reg"];
function cleanCustom(x) {
  if (x == null) return null; if (typeof x !== "object" || Array.isArray(x)) return null;
  const out = {}; let n = 0;
  for (const [k0, v0] of Object.entries(x)) {
    const k = String(k0).trim().replace(/\s+/g, " ").slice(0, 40); const v = String(v0 == null ? "" : v0).trim().slice(0, 500);
    if (!k || !v || k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (++n > 30) break; out[k] = v;
  }
  return out;
}
app.post("/api/contacts/edit", needUser, wrap(async (req, res) => {
  const b = req.body || {}; const cid = String(b.cid || ""), aid = String(b.aid || "");
  if (!cid === !aid) return res.status(400).json({ error: "Indica un contatto o un'azienda" });
  const keys = cid ? EDIT_C : EDIT_A; const set = {};
  for (const k of keys) if (b.set && Object.prototype.hasOwnProperty.call(b.set, k)) {
    let v = String(b.set[k] == null ? "" : b.set[k]).trim().slice(0, k === "web" || k === "li" || k === "lia" ? 300 : 200);
    if (k === "dip") { if (v === "") v = null; else { const n = parseInt(v.replace(/\D/g, ""), 10); if (!Number.isFinite(n)) return res.status(400).json({ error: "Dipendenti: scrivi un numero" }); v = n; } }
    if (k === "em" && v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return res.status(400).json({ error: "Email non valida" });
    set[k] = v;
  }
  if (aid && set.az === "") return res.status(400).json({ error: "Il nome dell'azienda non può essere vuoto" });
  if (cid && set.n === "" && set.c === "") return res.status(400).json({ error: "Serve almeno nome o cognome" });
  const custom = Object.prototype.hasOwnProperty.call(b, "x") ? cleanCustom(b.x) : undefined;
  if (custom === null) return res.status(400).json({ error: "Campi personalizzati non validi" });
  const ck = cid ? "x" : "ax"; const now = new Date().toISOString(); const by = "u" + req.user.id;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("LOCK TABLE docs IN SHARE ROW EXCLUSIVE MODE");
    const { rows: blocks } = await client.query("SELECT id,data FROM docs WHERE col='contatti' AND NOT deleted ORDER BY id");
    let found = 0, out = null;
    for (const bl of blocks) {
      let ch = false;
      const items = (bl.data.items || []).map(x => {
        if (cid ? x.id !== cid : x.aid !== aid) return x;
        const y = Object.assign({}, x);
        for (const [k, v] of Object.entries(set)) { if (v === "" || v == null) delete y[k]; else y[k] = v; }
        if (custom !== undefined) { if (Object.keys(custom).length) y[ck] = custom; else delete y[ck]; }
        if (cid) { y.mod = now; y.modBy = by; } else { y.amod = now; y.amodBy = by; } found++; ch = true; if (!out) out = y; return y;
      });
      if (ch) await putDoc("contatti", bl.id, Object.assign({}, bl.data, { items, n: items.length }), client);
    }
    if (!found) { await client.query("ROLLBACK"); return res.status(404).json({ error: cid ? "Contatto non trovato" : "Azienda non trovata" }); }
    await client.query("COMMIT");
    res.json({ ok: true, updated: found, contact: cid ? out : undefined });
  } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; } finally { client.release(); }
}));

// Date del file: "2026-12-07", "07/12/2026", "03/12/2026 ORE 16:30", "04/12/2026 09:30", seriale Excel
function parseImportDate(v) {
  const t = String(v || "").trim(); if (!t) return { giorno: "", ora: "" };
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2})[:.](\d{2}))?/);
  if (m) return { giorno: m[1] + "-" + m[2] + "-" + m[3], ora: m[4] ? m[4].padStart(2, "0") + ":" + m[5] : "" };
  m = t.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})(?:\D+?(\d{1,2})[:.](\d{2}))?/);
  if (m) { const y = m[3].length === 2 ? "20" + m[3] : m[3]; return { giorno: y + "-" + m[2].padStart(2, "0") + "-" + m[1].padStart(2, "0"), ora: m[4] ? m[4].padStart(2, "0") + ":" + m[5] : "" }; }
  if (/^\d{5}(\.\d+)?$/.test(t)) { const d = new Date(Math.round((parseFloat(t) - 25569) * 864e5)); const iso = d.toISOString(); return { giorno: iso.slice(0, 10), ora: iso.slice(11, 16) === "00:00" ? "" : iso.slice(11, 16) }; }
  return { giorno: "", ora: "" };
}
// ---------- pre-qualifica AI delle aziende ----------
// Breve scheda (circa 10 righe) su chi è l'azienda e come approcciarla, scritta da Claude con una ricerca sul web.
// Si salva sul doc condiviso aziende/<aid> (campo prequal), così la vedono tutte le campagne e i BDR.
// Chiave: OPENROUTER_API_KEY (scelta dell'utente) oppure, in alternativa, ANTHROPIC_API_KEY.
let anthropic = null;
function aiProvider() { return process.env.OPENROUTER_API_KEY ? "openrouter" : process.env.ANTHROPIC_API_KEY ? "anthropic" : null; }
function aiClient() {
  if (!anthropic) { const Anthropic = require("@anthropic-ai/sdk"); anthropic = new (Anthropic.default || Anthropic)(); }
  return anthropic;
}
const PREQUAL_MODEL = process.env.PREQUAL_MODEL || "claude-opus-5-5";
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || "anthropic/claude-sonnet-5";
const OR_BASE = (process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/$/, "");
function aiErr(msg, status) { const e = new Error(msg); e.status = status; return e; }
// registro d'uso: ogni richiesta a OpenRouter con utente, funzione e costo reale (usage.cost)
function aiUid(u) { const n = parseInt(String(u == null ? "" : u).replace(/^u/, ""), 10); return Number.isFinite(n) ? n : null; }
function logAi(meta, model, j, ok) {
  const u = (j && j.usage) || {};
  const cost = Number(u.cost != null ? u.cost : (u.total_cost != null ? u.total_cost : 0)) || 0;
  pool.query("INSERT INTO ai_uso(user_id,funzione,modello,costo,tok_in,tok_out,secondi,ok) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
    [aiUid(meta && meta.uid), String((meta && meta.fn) || "altro").slice(0, 40), String((j && j.model) || model || "").slice(0, 80), cost,
     parseInt(u.prompt_tokens != null ? u.prompt_tokens : u.input_tokens, 10) || null, parseInt(u.completion_tokens != null ? u.completion_tokens : u.output_tokens, 10) || null,
     Number(u.seconds) || null, !!ok]).catch(e => console.warn("ai_uso", e.message));
}
async function orPost(path, body, meta) {
  if (path === "/chat/completions") body = Object.assign({ usage: { include: true } }, body);
  let r;
  try { r = await fetch(OR_BASE + path, { method: "POST", headers: { Authorization: "Bearer " + process.env.OPENROUTER_API_KEY, "Content-Type": "application/json", "HTTP-Referer": process.env.PUBLIC_URL || "https://sdr-itahub-production.up.railway.app", "X-Title": "Ponte" }, body: JSON.stringify(body), signal: AbortSignal.timeout(120000) }); }
  catch (e) { logAi(meta, body.model, null, false); throw aiErr("OpenRouter non risponde: " + e.message, 502); }
  let j = {}; try { j = await r.json(); } catch (e) {}
  logAi(meta, body.model, j, r.ok && !j.error);
  if (!r.ok || j.error) { const m = (j.error && (j.error.message || j.error)) || ("HTTP " + r.status); const e = aiErr(r.status === 401 ? "La chiave OPENROUTER_API_KEY non è valida" : r.status === 402 ? "Credito OpenRouter esaurito" : "OpenRouter: " + String(m).slice(0, 200), r.status === 401 || r.status === 402 ? 502 : r.status >= 500 ? 502 : 400); e.orStatus = r.status; throw e; }
  return j;
}
// OpenRouter: prima la Responses API con lo strumento openrouter:web_search, se rifiutata il plugin "web" su chat/completions
async function askOpenRouter(system, user, meta) {
  try {
    const j = await orPost("/responses", { model: OPENROUTER_MODEL, instructions: system, input: user, max_output_tokens: 1500, tools: [{ type: "openrouter:web_search", parameters: { max_results: 5, max_uses: 2 } }] }, meta);
    const out = (j.output || []).filter(o => o.type === "message"); const last = out[out.length - 1];
    const t = last && (last.content || []).filter(c => c.type === "output_text").map(c => c.text).join("");
    if (t) return { text: t, model: j.model || OPENROUTER_MODEL, cut: j.status === "incomplete" };
  } catch (e) { if (e.status === 502) throw e; console.warn("openrouter responses", e.message); }
  const j = await orPost("/chat/completions", { model: OPENROUTER_MODEL, max_tokens: 4000, messages: [{ role: "system", content: system }, { role: "user", content: user }], plugins: [{ id: "web", max_results: 5 }] }, meta);
  const ch = (j.choices || [])[0] || {}; const m = ch.message || {};
  const t = typeof m.content === "string" ? m.content : (m.content || []).map(c => c.text || "").join("");
  return { text: t || "", model: j.model || OPENROUTER_MODEL, cut: ch.finish_reason === "length" };
}
async function askAnthropic(system, user) {
  const messages = [{ role: "user", content: user }]; let msg;
  for (let i = 0; i < 4; i++) {
    msg = await aiClient().messages.create({ model: PREQUAL_MODEL, max_tokens: 4000, system, output_config: { effort: "low" }, tools: [{ type: "web_search_20260318", name: "web_search", max_uses: 3 }], messages });
    if (msg.stop_reason !== "pause_turn") break;
    messages.push({ role: "assistant", content: msg.content });
  }
  if (msg.stop_reason === "refusal") throw aiErr("Claude non ha scritto la pre-qualifica per questa azienda", 502);
  // il testo finale è l'ultimo gruppo di blocchi di testo, dopo le ricerche
  const blocks = msg.content; let last = blocks.length - 1; while (last >= 0 && blocks[last].type !== "text") last--;
  let first = last; while (first > 0 && blocks[first - 1].type === "text") first--;
  return { text: blocks.slice(first, last + 1).map(b => b.text).join(""), model: msg.model, cut: msg.stop_reason === "max_tokens" };
}
// ---------- Nota vocale: il BDR detta com'è andata, Ponte trascrive e prepara la nota (solo la voce del BDR) ----------
const STT_MODEL = process.env.OPENROUTER_STT_MODEL || "openai/whisper-large-v3";
const VOCE_SYSTEM = `Sei l'assistente di un BDR (venditore al telefono) italiano. Ricevi la trascrizione di un suo vocale dettato subito dopo una chiamata.
Scrivi la nota da salvare nel CRM, in italiano, testo semplice senza markdown, al massimo 5 righe:
Riassunto: chi ha sentito e com'è andata, in una o due frasi.
Prossimi passi: cosa fare e quando, se detto (altrimenti scrivi "nessuno").
Aggiungi "Obiezioni:" solo se ne ha parlato. Non inventare nulla che non sia nella trascrizione.`;
const voceBusy = new Map();
app.post("/api/voce", needUser, wrap(async (req, res) => {
  if (!process.env.OPENROUTER_API_KEY) return res.status(503).json({ error: "Manca la chiave OPENROUTER_API_KEY su Railway" });
  const b = req.body || {};
  const audio = String(b.audio || ""), fmt = ["wav", "webm", "ogg", "mp3", "m4a"].includes(b.format) ? b.format : "wav";
  if (audio.length < 2000) return res.status(400).json({ error: "Registrazione troppo corta" });
  if (audio.length > 12e6) return res.status(413).json({ error: "Registrazione troppo lunga: massimo 2 minuti" });
  if (!/^[A-Za-z0-9+/=]+$/.test(audio.slice(0, 5000))) return res.status(400).json({ error: "Audio non valido" });
  const n = voceBusy.get(req.user.id) || 0; if (n >= 2) return res.status(429).json({ error: "Aspetta che finisca la trascrizione in corso" });
  voceBusy.set(req.user.id, n + 1);
  try {
    let stt;
    try { stt = await orPost("/audio/transcriptions", { model: STT_MODEL, input_audio: { data: audio, format: fmt }, language: "it" }, { uid: req.user.id, fn: "nota vocale" }); }
    catch (e) { return res.status(e.status || 502).json({ error: "Trascrizione non riuscita: " + e.message }); }
    const testo = String(stt.text || "").trim();
    if (!testo) return res.json({ testo: "", nota: "" });
    let nota = testo;
    try {
      const j = await orPost("/chat/completions", { model: OPENROUTER_MODEL, max_tokens: 600, messages: [{ role: "system", content: VOCE_SYSTEM }, { role: "user", content: "Trascrizione del vocale:\n" + testo.slice(0, 8000) }] }, { uid: req.user.id, fn: "nota vocale" });
      const m = ((j.choices || [])[0] || {}).message || {};
      const t = typeof m.content === "string" ? m.content : (m.content || []).map(c => c.text || "").join("");
      if (t && t.trim()) nota = t.trim();
    } catch (e) { console.warn("voce riassunto", e.message); }
    res.json({ testo, nota });
  } finally { const k = (voceBusy.get(req.user.id) || 1) - 1; if (k > 0) voceBusy.set(req.user.id, k); else voceBusy.delete(req.user.id); }
}));

// ---------- Task dalle note: l'AI legge la nota e propone le cose da fare; il BDR conferma prima che nascano ----------
const NOTE_TASK_SYSTEM = `Sei l'assistente di un BDR (venditore al telefono) italiano. Ricevi una nota scritta dopo una chiamata.
Estrai solo le azioni concrete che il BDR deve fare dopo (richiamare, mandare email o listino, fissare la demo, cercare un altro referente...).
Rispondi SOLO con JSON valido, senza altro testo: {"task":[{"testo":"...","giorno":"YYYY-MM-DD o vuoto","ora":"HH:MM o vuoto","tipo":"richiama|email|demo|altro"}]}
- testo: breve e all'imperativo, max 80 caratteri, con il nome della persona se c'è (es. "Richiamare Mario Rossi per il preventivo").
- giorno: calcola la data se la nota la indica anche in modo relativo (domani, giovedì, settimana prossima = lunedì prossimo, tra 15 giorni). Se non c'è, vuoto.
- ora: solo se detta. Mattina senza ora = "", pomeriggio senza ora = "".
- Niente azioni già fatte, niente inventate. Se non c'è niente da fare: {"task":[]}. Al massimo 4 task.`;
function romaOggi() { const d = new Date(new Date().toLocaleString("en-US", { timeZone: "Europe/Rome" })); return d; }
app.post("/api/note-task", needUser, wrap(async (req, res) => {
  if (!process.env.OPENROUTER_API_KEY) return res.status(503).json({ error: "Manca la chiave OPENROUTER_API_KEY su Railway" });
  const nota = String((req.body || {}).nota || "").trim().slice(0, 4000);
  if (nota.length < 8) return res.json({ task: [] });
  const ctx = (req.body || {}).ctx || {};
  const d = romaOggi(), GG = ["domenica", "lunedì", "martedì", "mercoledì", "giovedì", "venerdì", "sabato"];
  const oggi = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  const user = "Oggi è " + GG[d.getDay()] + " " + oggi + ", ore " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0") + ".\n"
    + (ctx.chi ? "Contatto: " + String(ctx.chi).slice(0, 120) + "\n" : "") + (ctx.azienda ? "Azienda: " + String(ctx.azienda).slice(0, 120) + "\n" : "")
    + "Nota:\n" + nota;
  const j = await orPost("/chat/completions", { model: OPENROUTER_MODEL, max_tokens: 700, messages: [{ role: "system", content: NOTE_TASK_SYSTEM }, { role: "user", content: user }] }, { uid: req.user.id, fn: "task dalle note" });
  const m = ((j.choices || [])[0] || {}).message || {};
  const t = typeof m.content === "string" ? m.content : (m.content || []).map(c => c.text || "").join("");
  let out = []; try { const x = JSON.parse((t.match(/\{[\s\S]*\}/) || ["{}"])[0]); out = Array.isArray(x.task) ? x.task : []; } catch (e) {}
  out = out.slice(0, 4).map(x => ({
    testo: String(x.testo || "").trim().slice(0, 160),
    giorno: /^\d{4}-\d{2}-\d{2}$/.test(x.giorno || "") && x.giorno >= oggi ? x.giorno : "",
    ora: /^\d{1,2}:\d{2}$/.test(x.ora || "") ? x.ora.padStart(5, "0") : "",
    tipo: ["richiama", "email", "demo", "altro"].includes(x.tipo) ? x.tipo : "altro",
  })).filter(x => x.testo);
  res.json({ task: out });
}));

// ---------- Admin: uso e costo di OpenRouter ----------
app.get("/api/admin/ai-uso", needAdmin, wrap(async (req, res) => {
  const mese = /^\d{4}-\d{2}$/.test(String(req.query.mese || "")) ? String(req.query.mese) : null;
  const M = "to_char(at AT TIME ZONE 'Europe/Rome','YYYY-MM')", D = "to_char(at AT TIME ZONE 'Europe/Rome','YYYY-MM-DD')";
  const meseOra = mese || (await pool.query(`SELECT ${M.replace("at ", "now() ")} AS m`)).rows[0].m;
  // Arricchitore e Apollo: crediti per servizio/azione/utente nel mese e registro delle azioni
  const { rows: ext } = await pool.query(`SELECT servizio, azione, user_id, COUNT(*)::int n, COALESCE(SUM(crediti),0)::float crediti, COALESCE(SUM(euro),0)::float euro, COUNT(*) FILTER (WHERE NOT ok)::int errori FROM ext_uso WHERE ${M}=$1 GROUP BY 1,2,3`, [meseOra]);
  const { rows: extLog } = await pool.query(`SELECT at, servizio, azione, user_id, aid, cid, rif, crediti::float, euro::float, ok, errore FROM ext_uso WHERE ${M}=$1 ORDER BY at DESC LIMIT 500`, [meseOra]);
  const { rows: extOggi } = await pool.query(`SELECT servizio, COUNT(*)::int n, COALESCE(SUM(crediti),0)::float crediti, COALESCE(SUM(euro),0)::float euro FROM ext_uso WHERE ${D}=to_char(now() AT TIME ZONE 'Europe/Rome','YYYY-MM-DD') GROUP BY 1`);
  const q = async (sel, where, args) => (await pool.query(`SELECT ${sel}, COUNT(*)::int AS n, COALESCE(SUM(costo),0)::float AS costo, COUNT(*) FILTER (WHERE NOT ok)::int AS errori FROM ai_uso ${where} GROUP BY 1${sel.includes(" AS f") ? ",2" : ""} ORDER BY 1 DESC`, args)).rows;
  const mesi = await q(M + " AS k", "WHERE at > now() - interval '370 days'", []);
  const giorni = await q(D + " AS k", "WHERE " + M + "=$1", [meseOra]);
  const utenti = await q("user_id AS k", "WHERE " + M + "=$1", [meseOra]);
  const funzioni = await q("funzione AS k", "WHERE " + M + "=$1", [meseOra]);
  const utFun = await q("user_id AS k, funzione AS f", "WHERE " + M + "=$1", [meseOra]);
  const { rows: oggi } = await pool.query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(costo),0)::float AS costo FROM ai_uso WHERE ${D}=to_char(now() AT TIME ZONE 'Europe/Rome','YYYY-MM-DD')`);
  // liste comprate o preventivate nel mese (spesa per inserire aziende nuove)
  const { rows: lr } = await pool.query("SELECT user_id, at, data FROM tm_ordini ORDER BY at DESC LIMIT 300");
  const inMese = d => { if (!d) return false; const x = new Date(d); return !isNaN(x) && x.toLocaleDateString("sv-SE", { timeZone: "Europe/Rome" }).slice(0, 7) === meseOra; };
  const liste = lr.map(r => ({ id: r.data.id, user_id: r.user_id, creato: r.data.creato || r.at, descr: r.data.descr || r.data.targetDescription || "", aziende: r.data.contactsCount || 0, euro: (Number(r.data.subtotal) || 0) / 100, pagato: !!r.data.pagato, pagatoAt: r.data.purchasedAt || r.data.pagatoVisto || null, importato: r.data.importato || null, righe: r.data.righe || null }))
    .filter(o => inMese(o.creato) || inMese(o.pagatoAt) || inMese(o.importato));
  // budget del mese corrente per ogni BDR attivo
  const { rows: sdr } = await pool.query("SELECT id, role FROM users WHERE active ORDER BY name");
  const usati = await bdgUsati(null), budget = [];
  for (const u of sdr) { if (isAdminRole(u.role)) continue; const lim = await bdgLimiti(u.id); const x = { uid: u.id };
    for (const sv of ["Arricchitore", "Apollo"]) x[sv] = { usati: (usati.find(r => r.user_id === u.id && r.servizio === sv) || { n: 0 }).n, limite: lim[sv] };
    budget.push(x); }
  res.json({ mese: meseOra, mesi, giorni, utenti, funzioni, utFun, oggi: oggi[0], ext, extLog, extOggi, liste, budget });
}));

const prequalBusy = new Set();
async function aziendaInfo(aid) {
  const { rows } = await pool.query("SELECT data FROM docs WHERE col='contatti' AND NOT deleted");
  let az = null; const ruoli = [];
  for (const r of rows) for (const c of (r.data.items || [])) if (c.aid === aid) {
    if (!az || (az.segnaposto && !c.segnaposto)) az = c;
    if (c.t && !c.segnaposto && ruoli.length < 15) ruoli.push(c.t);
  }
  if (!az) return null;
  const { rows: ca } = await pool.query("SELECT DISTINCT data->>'campagna' AS c FROM docs WHERE col='assegna' AND NOT deleted AND (id=$1 OR id LIKE $2)", [aid, aid + "@%"]);
  const descr = (await getDoc("config", "campagne_descr")) || {};
  const campagne = ca.map(r => r.c).filter(Boolean).map(c => descr[c] ? c + " (" + descr[c] + ")" : c);
  return { nome: az.az || "", settore: az.set || "", citta: az.cit || "", regione: az.reg || "", dipendenti: az.dip != null ? az.dip : "", sito: az.web || "", linkedin: az.lia || "", ruoli, campagne };
}
const PREQUAL_SYSTEM = `Sei un analista che prepara i BDR (venditori al telefono) di un'azienda italiana prima di una chiamata a freddo.
Scrivi in italiano al massimo 4 righe brevi, testo semplice senza markdown, esattamente così:
Chi sono: cosa fa l'azienda, dimensione e sede, in una o due frasi.
Market fit: Alto, Medio o Basso, poi il motivo in una frase rispetto alle campagne per cui la chiamiamo.
Aggiungi una terza riga "Chi cercare:" solo se dai dati emerge chiaramente il ruolo giusto. Nient'altro.
Usa la ricerca web per verificare chi sono; se non trovi nulla scrivi "non trovato" invece di inventare. Niente fonti o link.`;
async function runPrequal(aid, uid) {
  const prov = aiProvider(); if (!prov) throw aiErr("Manca la chiave OPENROUTER_API_KEY su Railway", 503);
  const info = await aziendaInfo(aid); if (!info) throw aiErr("Azienda non trovata", 404);
  const dati = Object.entries({ Azienda: info.nome, Settore: info.settore, Città: info.citta, Regione: info.regione, Dipendenti: info.dipendenti, "Sito web": info.sito, "LinkedIn": info.linkedin, "Ruoli dei contatti che abbiamo": info.ruoli.join("; "), "Campagne per cui la chiamiamo": info.campagne.join("; ") }).filter(([, v]) => v !== "" && v != null).map(([k, v]) => k + ": " + v).join("\n");
  const user = "Prepara la pre-qualifica di questa azienda.\n\n" + dati;
  const r = prov === "openrouter" ? await askOpenRouter(PREQUAL_SYSTEM, user, { uid, fn: "pre-qualifica" }) : await askAnthropic(PREQUAL_SYSTEM, user);
  // via OpenRouter le citazioni arrivano come link markdown: si tolgono
  const testo = String(r.text || "").replace(/\s*\[([^\]]*)\]\((https?:[^)]+)\)/g, "").replace(/\(\s*https?:\/\/[^)]+\)/g, "").replace(/\*\*/g, "").replace(/^#+\s*/gm, "").replace(/\n{2,}/g, "\n").trim();
  if (!testo) throw aiErr("Risposta vuota, riprova", 502);
  const msg = { model: r.model, stop_reason: r.cut ? "max_tokens" : "end_turn" };
  const prequal = { testo: testo.split("\n").slice(0, 4).join("\n").slice(0, 900), at: new Date().toISOString(), by: uid, model: msg.model, troncata: msg.stop_reason === "max_tokens" || undefined };
  const bucket = (parseInt(aid.replace(/\D/g, ""), 10) || 0) % 4;
  await pool.query(
    `INSERT INTO docs(col,id,data,deleted,seq,updated_at) VALUES('aziende',$1,$2,false,nextval('docs_seq'),now())
     ON CONFLICT (col,id) DO UPDATE SET data=docs.data || jsonb_build_object('prequal', EXCLUDED.data->'prequal'), deleted=false, seq=nextval('docs_seq'), updated_at=now()`,
    [aid, JSON.stringify({ aid, bucket, storico: [], esito: "", chiamate: 0, ultimo: "", by: null, prequal })]);
  return prequal;
}
// Limiti pre-qualifica (scelta utente 2026-12-11): config/ai_limiti {pqGiorno: per BDR al giorno, pqMese: spesa massima del mese in $ per tutte le pre-qualifiche}
const PQ_DEF = { pqGiorno: 20, pqMese: 60, pqGiornoTot: 1 }; // pqGiornoTot: tetto di spesa al giorno per tutti (utente 2026-12-11: 1 al giorno)
async function pqStato(user) {
  const c = Object.assign({}, PQ_DEF, (await getDoc("config", "ai_limiti")) || {});
  const D = "to_char(at AT TIME ZONE 'Europe/Rome','YYYY-MM-DD')";
  const { rows: g } = await pool.query(`SELECT COUNT(*)::int n FROM ai_uso WHERE funzione='pre-qualifica' AND user_id=$1 AND ${D}=to_char(now() AT TIME ZONE 'Europe/Rome','YYYY-MM-DD')`, [user.id]);
  const { rows: m } = await pool.query(`SELECT COALESCE(SUM(costo),0)::float c FROM ai_uso WHERE funzione='pre-qualifica' AND to_char(at AT TIME ZONE 'Europe/Rome','YYYY-MM')=to_char(now() AT TIME ZONE 'Europe/Rome','YYYY-MM')`);
  const { rows: gt } = await pool.query(`SELECT COALESCE(SUM(costo),0)::float c FROM ai_uso WHERE funzione='pre-qualifica' AND ${D}=to_char(now() AT TIME ZONE 'Europe/Rome','YYYY-MM-DD')`);
  const admin = isAdminRole(user.role);
  return { giorno: { usati: g[0].n, limite: admin ? null : +c.pqGiorno }, oggi: { spesa: Math.round(gt[0].c * 100) / 100, limite: +c.pqGiornoTot }, mese: { spesa: Math.round(m[0].c * 100) / 100, limite: +c.pqMese }, admin };
}
async function pqCheck(user) {
  const st = await pqStato(user);
  if (st.mese.limite > 0 && st.mese.spesa >= st.mese.limite) throw aiErr(`Raggiunto il tetto di spesa del mese per le pre-qualifiche (${st.mese.spesa} / ${st.mese.limite} $). L'admin può alzarlo in Admin › Uso AI e crediti.`, 429);
  if (st.oggi.limite > 0 && st.oggi.spesa >= st.oggi.limite) throw aiErr(`Raggiunto il tetto di spesa di oggi per le pre-qualifiche (${st.oggi.spesa} / ${st.oggi.limite} $). Si riparte domani.`, 429);
  if (st.giorno.limite != null && st.giorno.usati >= st.giorno.limite) throw aiErr(`Hai già fatto ${st.giorno.usati} pre-qualifiche oggi: il massimo è ${st.giorno.limite} al giorno.`, 429);
  return st;
}
app.post("/api/aziende/:aid/prequal", needUser, wrap(async (req, res) => {
  const aid = String(req.params.aid || ""); if (!/^[A-Za-z0-9_\-.]{1,80}$/.test(aid)) return res.status(400).json({ error: "Azienda non valida" });
  try { await pqCheck(req.user); } catch (e) { return res.status(e.status || 429).json({ error: e.message }); }
  if (prequalBusy.has(aid)) return res.status(409).json({ error: "Pre-qualifica già in preparazione" });
  prequalBusy.add(aid);
  try { res.json({ ok: true, prequal: await runPrequal(aid, "u" + req.user.id) }); }
  catch (e) {
    console.warn("prequal", aid, e.status || "", e.message);
    if (e.headers) return res.status(502).json({ error: e.status === 401 ? "La chiave ANTHROPIC_API_KEY non è valida" : "Servizio AI non disponibile ora, riprova tra poco" }); // errore dell'API Anthropic
    res.status(e.status || 500).json({ error: e.message });
  }
  finally { prequalBusy.delete(aid); }
}));
app.get("/api/prequal/stato", needUser, wrap(async (req, res) => res.json({ attiva: !!aiProvider(), arricchitore: !!process.env.TARGETMAIL_API_KEY, limiti: await pqStato(req.user).catch(() => null) })));

// ---------- TargetMail (API a consumo: si paga a chiamata) ----------
// Chiave in TARGETMAIL_API_KEY. Documentati: GET /v1/enrich?vat_number=IT... (Bearer). Ricerca per ragione sociale e comune: /v1/search.
// I nomi dei parametri non documentati si possono cambiare senza codice con TARGETMAIL_SEARCH_PARAMS / TARGETMAIL_DOMAIN_PARAM.
const TM_BASE = (process.env.TARGETMAIL_BASE_URL || "https://api.targetmail.it/v1").replace(/\/$/, "");
async function tmGet(path, params) {
  if (!process.env.TARGETMAIL_API_KEY) throw aiErr("Arricchitore non attivo: manca la chiave TARGETMAIL_API_KEY su Railway", 503);
  const u = new URL(TM_BASE + path); for (const [k, v] of Object.entries(params)) if (v !== "" && v != null) u.searchParams.set(k, v);
  const r = await fetch(u, { headers: { Authorization: "Bearer " + process.env.TARGETMAIL_API_KEY, Accept: "application/json" }, signal: AbortSignal.timeout(75000) });
  let j = null; const txt = await r.text(); try { j = JSON.parse(txt); } catch (e) {}
  const stx = reqCtx.getStore(), nuova = stx && stx.req && stx.req.path === "/api/arricchitore/dati";
  const az = path === "/enrich" ? (nuova ? "Dati per nuova azienda" : "Arricchisci azienda") : path === "/search" ? "Cerca aziende" : path;
  const cr = j && (j.credits_charged != null ? j.credits_charged : j.meta && j.meta.credits_charged);
  logExt("Arricchitore", az, r.ok ? (cr != null ? cr : path === "/enrich" ? (params.include_financials ? 3 : 1) : 0) : 0, r.ok, { rif: params.vat_number || params.domain || params.company || params.name || "", errore: r.ok ? "" : "HTTP " + r.status });
  if (!r.ok) { const m = j && (j.error && (j.error.message || j.error) || j.message || j.detail); throw aiErr(r.status === 401 || r.status === 403 ? "Arricchitore: la chiave non è valida" : r.status === 402 ? "Arricchitore: crediti esauriti" : r.status === 404 ? "Nessuna azienda trovata" : "Arricchitore: " + String(m || ("errore " + r.status)).slice(0, 200), r.status === 404 ? 404 : r.status === 400 || r.status === 422 ? 400 : 502); }
  return j;
}
// enrich sempre con i dati economici (dipendenti, fatturato: stesso costo); se l'API non accetta ancora il parametro, si riprova senza
async function tmEnrich(params) {
  try { return await tmGet("/enrich", Object.assign({}, params, { include_financials: "true" })); }
  catch (e) { if (e.status === 400 || e.status === 422) return tmGet("/enrich", params); throw e; }
}
// legge i campi qualunque sia la forma della risposta (gruppi annidati: identificativi, classificazione, geografia, contatti)
function tmFlat(o, out = {}, depth = 0) {
  if (!o || typeof o !== "object" || depth > 4) return out;
  for (const [k, v] of Object.entries(o)) {
    if (v && typeof v === "object" && !Array.isArray(v)) tmFlat(v, out, depth + 1);
    else if (Array.isArray(v)) { if (v.length && typeof v[0] !== "object" && !(k.toLowerCase() in out)) out[k.toLowerCase()] = v.join(", "); }
    else if (v !== "" && v != null && !(k.toLowerCase() in out)) out[k.toLowerCase()] = String(v);
  }
  return out;
}
const TM_F = {
  nome: ["company", "company_name", "name", "ragione_sociale", "denominazione", "business_name", "legal_name"],
  piva: ["vat_number", "vat", "piva", "partita_iva", "vat_code"],
  cf: ["tax_code", "codice_fiscale", "fiscal_code"],
  web: ["website", "sito", "web", "url", "domain"],
  tel: ["phone", "telefono", "phone_number", "tel"],
  email: ["email", "mail"],
  pec: ["pec", "pec_email"],
  ind: ["address", "indirizzo", "street", "full_address"],
  cit: ["municipality", "comune", "city", "town"],
  prov: ["province", "provincia", "province_code"],
  reg: ["region", "regione"],
  cap: ["postal_code", "cap", "zip", "zip_code"],
  ateco: ["ateco", "ateco_code", "ateco_2007", "codice_ateco"],
  atecoDescr: ["ateco_description", "ateco_desc", "activity", "attivita", "sector", "settore", "description"],
  forma: ["legal_form", "forma_giuridica"],
  dip: ["employee_count", "employees", "dipendenti", "n_employees", "employees_count", "employee_range", "employees_range"],
  fatturato: ["revenue", "fatturato", "turnover", "annual_revenue", "revenue_amount"],
  macro: ["macro_category", "macrocategory", "macrocategoria", "category", "category_name", "categoria"],
  micro: ["micro_category", "microcategory", "microcategoria", "subcategory", "sub_category", "subcategory_name", "sottocategoria"],
  fonte: ["source", "data_source", "sources", "fonte", "origin"], verificato: ["verified_at", "updated_at"],
  valuta: ["currency", "valuta"], annoBil: ["last_balance_year", "balance_year", "anno_bilancio"],
  score: ["credit_score", "score"], rating: ["risk_band", "risk_rating", "rating"]
};
function tmNorm(o) {
  const f = tmFlat(o), out = {}; for (const [k, al] of Object.entries(TM_F)) for (const a of al) if (f[a]) { out[k] = f[a].slice(0, 300); break; }
  // categorie come oggetti {id, name}: prendi il nome
  const nm = v => v && typeof v === "object" && !Array.isArray(v) ? (v.name || v.nome || v.label || v.description || "") : "";
  if (o && typeof o === "object") { for (const [k, al] of [["macro", ["macro_category", "macrocategory", "category"]], ["micro", ["micro_category", "microcategory", "subcategory", "sub_category"]]]) for (const a of al) if (nm(o[a])) { out[k] = String(nm(o[a])).slice(0, 300); break; }
    if (Array.isArray(o.sources) && o.sources.length) out.fonte = o.sources.map(x => typeof x === "object" ? nm(x) || x.type || "" : x).filter(Boolean).join(", ").slice(0, 300); }
  return out;
}
function tmList(j) {
  if (Array.isArray(j)) return j;
  if (j && typeof j === "object") { for (const k of ["results", "data", "items", "companies", "list"]) if (Array.isArray(j[k])) return j[k]; for (const v of Object.values(j)) if (Array.isArray(v) && v.length && typeof v[0] === "object") return v; if (j.data && typeof j.data === "object") return tmList(j.data); }
  return j && typeof j === "object" ? [j] : [];
}
const tmVat = v => { const d = String(v || "").replace(/\s/g, "").toUpperCase().replace(/^IT/, ""); return /^\d{11}$/.test(d) ? "IT" + d : ""; };
const tmDomain = u => { try { return new URL(/^https?:/i.test(u) ? u : "https://" + u).hostname.replace(/^www\./i, "").toLowerCase(); } catch (e) { return ""; } };
// Scrive i dati dell'Arricchitore nei campi dell'azienda: riempie quelli vuoti (settore, città, indirizzo, sito, dipendenti)
// e mette il resto nei campi personalizzati dell'azienda (ragione sociale, P.IVA, email, PEC, fatturato...), aggiornandoli.
async function tmInAnagrafica(aid, tm, uid) {
  const eur = v => isFinite(+v) && v !== "" ? Number(v).toLocaleString("it-IT", { style: "currency", currency: /^[A-Z]{3}$/.test(tm.valuta || "") ? tm.valuta : "EUR", maximumFractionDigits: 0 }) : v;
  const base = { set: tm.atecoDescr, cit: tm.cit, ind: tm.ind, web: tm.web };
  const dip = parseInt(String(tm.dip || "").replace(/\D/g, ""), 10);
  const extra = { "Ragione sociale": tm.nome, "P.IVA": tm.piva ? String(tm.piva).replace(/^IT/i, "") : "", "Forma giuridica": tm.forma, "Email aziendale": tm.email, "PEC": tm.pec,
    "Telefono (Arricchitore)": tm.tel, "ATECO": [tm.ateco, tm.atecoDescr].filter(Boolean).join(" · "), "Provincia": tm.prov,
    "Fatturato": tm.fatturato ? eur(tm.fatturato) + (tm.annoBil ? " (" + tm.annoBil + ")" : "") : "", "Ultimo bilancio": tm.annoBil, "Dipendenti (bilancio)": tm.dip,
    "Macrocategoria": tm.macro, "Microcategoria": tm.micro, "Credit score": tm.score, "Rating": tm.rating,
    "Fonte del dato": (tm.fonte || "Arricchitore") + (tm.verificato && !isNaN(new Date(tm.verificato)) ? " · verificato il " + new Date(tm.verificato).toLocaleDateString("it-IT", { timeZone: "Europe/Rome" }) : "") };
  if (!base.set && (tm.micro || tm.macro)) base.set = tm.micro || tm.macro;
  const client = await pool.connect(); let n = 0;
  try {
    await client.query("BEGIN");
    await client.query("LOCK TABLE docs IN SHARE ROW EXCLUSIVE MODE");
    const { rows: blocks } = await client.query("SELECT id,data FROM docs WHERE col='contatti' AND NOT deleted ORDER BY id");
    const now = new Date().toISOString();
    for (const bl of blocks) {
      let ch = false;
      const items = (bl.data.items || []).map(x => {
        if (x.aid !== aid) return x;
        const y = Object.assign({}, x);
        for (const [k, v] of Object.entries(base)) if (v && !y[k]) { y[k] = String(v).slice(0, 300); n++; }
        if (Number.isFinite(dip) && y.dip == null) { y.dip = dip; n++; }
        const ax = Object.assign({}, y.ax || {});
        for (const [k, v] of Object.entries(extra)) if (v != null && String(v).trim()) { ax[k] = String(v).trim().slice(0, 500); n++; }
        y.ax = ax; y.amod = now; y.amodBy = uid; ch = true; return y;
      });
      if (ch) await putDoc("contatti", bl.id, Object.assign({}, bl.data, { items, n: items.length }), client);
    }
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  return n;
}
async function tmEnrichAid(aid, pivaIn, uid, finanza) {
  const info = await aziendaInfo(aid); if (!info) throw aiErr("Azienda non trovata", 404);
  const prev = (await getDoc("aziende", aid)) || {};
  const vat = tmVat(pivaIn) || tmVat(prev.tm && prev.tm.piva); const dom = tmDomain(info.sito);
  if (!vat && !dom) throw aiErr("Scrivi la partita IVA: l'azienda non ha un sito web", 400);
  const params = vat ? { vat_number: vat } : { [process.env.TARGETMAIL_DOMAIN_PARAM || "domain"]: dom };
  const raw = await tmEnrich(params);
  const tm = Object.assign(tmNorm(Array.isArray(raw) ? raw[0] : raw), { at: new Date().toISOString(), by: uid, da: vat ? "piva" : "sito" });
  if (!tm.piva && vat) tm.piva = vat;
  const upd = { tm }; if (!prev.fisso && tm.tel) upd.fisso = tm.tel;
  const bucket = (parseInt(aid.replace(/\D/g, ""), 10) || 0) % 4;
  await pool.query(
    `INSERT INTO docs(col,id,data,deleted,seq,updated_at) VALUES('aziende',$1,$2,false,nextval('docs_seq'),now())
     ON CONFLICT (col,id) DO UPDATE SET data=docs.data || $3::jsonb, deleted=false, seq=nextval('docs_seq'), updated_at=now()`,
    [aid, JSON.stringify(Object.assign({ aid, bucket, storico: [], esito: "", chiamate: 0, ultimo: "", by: null }, upd)), JSON.stringify(upd)]);
  console.log("arricchitore enrich", aid, Object.keys(tmFlat(raw)).join(","));
  const campi = await tmInAnagrafica(aid, tm, uid).catch(e => { console.error("arricchitore anagrafica", e.message); return 0; });
  return { tm, fisso: upd.fisso || null, campi };
}
// Dominio per Apollo: sito o email aziendale salvati dall'Arricchitore; se c'è solo la P.IVA, prima si arricchisce
async function domainForApollo(aid, uid) {
  const d = (await getDoc("aziende", aid)) || {}; let tm = d.tm || {};
  const fromTm = t => tmDomain(t.web || "") || (t.email && !/@(gmail|libero|hotmail|yahoo|virgilio|alice|tiscali|pec|legalmail)\./i.test(t.email) ? String(t.email).split("@")[1].toLowerCase() : "");
  if (fromTm(tm)) return fromTm(tm);
  if (tm.piva && process.env.TARGETMAIL_API_KEY && !tm.web) { try { await bdgCheck("Arricchitore", 1); tm = (await tmEnrichAid(aid, tm.piva, uid)).tm; } catch (e) { console.warn("apollo/arricchitore", e.message); } }
  return fromTm(tm);
}
app.post("/api/aziende/:aid/arricchisci", needUser, wrap(async (req, res) => {
  const aid = String(req.params.aid || ""); if (!/^[A-Za-z0-9_\-.]{1,80}$/.test(aid)) return res.status(400).json({ error: "Azienda non valida" });
  try { await bdgCheck("Arricchitore", 1); res.json(Object.assign({ ok: true }, await tmEnrichAid(aid, req.body && req.body.piva, "u" + req.user.id, req.body && req.body.finanza))); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));
// Arricchitore: dati completi di un'azienda da P.IVA (1 credito), tenuti 30 minuti per l'import che segue
const tmCache = new Map();
app.post("/api/arricchitore/dati", needAdmin, wrap(async (req, res) => {
  const vat = tmVat(req.body && req.body.piva); if (!vat) return res.status(400).json({ error: "P.IVA non valida" });
  const hit = tmCache.get(vat); if (hit && Date.now() - hit.t < 30 * 60000) return res.json({ ok: true, tm: hit.tm });
  try {
    const raw = await tmEnrich({ vat_number: vat });
    const tm = tmNorm(Array.isArray(raw) ? raw[0] : raw); tm.piva = vat;
    const loc = [tm.cit, tm.prov, tm.reg].join(" "); tm.regione = SICILIA.test(loc) ? "Sicilia" : SARDEGNA.test(loc) ? "Sardegna" : "Altro";
    tmCache.set(vat, { t: Date.now(), tm }); res.json({ ok: true, tm });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));
// ---------- Arricchitore: ricerca per pubblico (audience-searches) ----------
// Elenchi pubblici per tradurre gli id: regioni, province (zones), settori (categories), sottosettori. Senza chiave, paginati.
const TM_ROOT = (process.env.TARGETMAIL_LISTS_URL || new URL(TM_BASE).origin).replace(/\/$/, "");
let tmListe = null, tmListeAt = 0, tmListeP = null;
function tmItems(j) {
  if (Array.isArray(j)) return j;
  if (!j || typeof j !== "object") return [];
  for (const k of ["data", "items", "results", "rows", "list", "records"]) if (Array.isArray(j[k])) return j[k];
  for (const v of Object.values(j)) if (Array.isArray(v) && v.length && typeof v[0] === "object") return v;
  return [];
}
function tmPages(j) { if (!j || typeof j !== "object") return 1; const m = j.meta || j.pagination || j; return +(m.pageCount || m.totalPages || m.pages || m.last_page || 1) || 1; }
function tmLi(o) {
  const id = o.id != null ? o.id : (o.zoneId != null ? o.zoneId : o.categoryId);
  const name = o.name || o.nome || o.title || o.label || o.description || "";
  const out = { id: +id, name: String(name) };
  const rid = o.regionId != null ? o.regionId : o.region_id != null ? o.region_id : o.region && typeof o.region === "object" ? o.region.id : null; if (rid != null) out.regionId = +rid;
  const cid = o.categoryId != null ? o.categoryId : o.category_id != null ? o.category_id : o.category && typeof o.category === "object" ? o.category.id : null; if (cid != null) out.categoryId = +cid;
  if (o.code || o.sigla || o.abbreviation) out.code = String(o.code || o.sigla || o.abbreviation);
  return out;
}
async function tmLista(path) {
  const all = [];
  for (let page = 1; page <= 30; page++) {
    const u = new URL(TM_ROOT + path); u.searchParams.set("limit", "100"); u.searchParams.set("page", String(page));
    const r = await fetch(u, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw aiErr("Arricchitore: elenco " + path + " non disponibile (" + r.status + ")", 502);
    const j = await r.json(); const it = tmItems(j).map(tmLi).filter(x => Number.isFinite(x.id)); all.push(...it);
    if (page >= tmPages(j) || !it.length) break;
  }
  return all.sort((a, b) => a.name.localeCompare(b.name, "it"));
}
async function getTmListe() {
  if (tmListe && Date.now() - tmListeAt < 24 * 3600000) return tmListe;
  if (!tmListeP) tmListeP = (async () => {
    // niente /subcategories: richiesta del fornitore (2026-12-05)
    const [regioni, province, settori] = await Promise.all(["/regions", "/zones", "/categories"].map(tmLista));
    tmListe = { regioni, province, settori, sottosettori: [] }; tmListeAt = Date.now(); return tmListe;
  })().finally(() => { tmListeP = null; });
  return tmListeP;
}
// ---------- Arricchitore: acquisto di una lista (preventivo → link di acquisto → ordine → CSV) ----------
// Servono il token di login TargetMail (TARGETMAIL_JWT) e l'id cliente (TARGETMAIL_USER_ID), solo lato server: l'id non arriva mai dal browser.
const TM_PRODOTTI = { starter: "Starter (con telefono)", verified: "Business (con email)", intelligence: "Intelligence (email e dati aggiuntivi)" };
async function tmOrd(method, path, body) {
  const jwt = process.env.TARGETMAIL_JWT;
  if (!jwt) throw aiErr("Acquisto liste non attivo: manca TARGETMAIL_JWT su Railway", 503);
  const r = await fetch(TM_ROOT + path, { method, headers: { Authorization: "Bearer " + jwt, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(90000) });
  const txt = await r.text(); let j = null; try { j = JSON.parse(txt); } catch (e) {}
  if (!r.ok) {
    const m = j && (j.message || (j.error && (j.error.message || j.error)) || j.detail);
    throw aiErr(r.status === 401 ? "Arricchitore: il token di login (TARGETMAIL_JWT) è scaduto o non valido, rimettilo su Railway" : r.status === 403 ? "Arricchitore: questo account non può vedere l'ordine" : "Arricchitore: " + (typeof m === "string" ? m : "errore " + r.status).slice(0, 200), r.status === 401 || r.status === 403 ? 502 : r.status >= 500 ? 502 : 400);
  }
  return j != null ? j : txt;
}
const tmQ = j => (j && (j.quote || j.data)) || j || {};
function tmOrdRec(prev, q) {
  const o = Object.assign({}, prev);
  for (const k of ["id", "contactsCount", "subtotal", "unitPrice", "purchasedAt", "foreignPaymentId", "fileStatus", "fileName", "dataProductCode", "targetDescription"]) if (q[k] !== undefined) o[k] = q[k];
  if (q.searchQuery) o.searchQuery = q.searchQuery;
  o.pagato = !!(o.purchasedAt && o.foreignPaymentId); o.pronto = o.fileStatus === "completed" && !!o.fileName;
  return o;
}
async function tmOrdSave(id, data, uid) {
  await pool.query("INSERT INTO tm_ordini(quote_id,user_id,data) VALUES($1,$2,$3) ON CONFLICT (quote_id) DO UPDATE SET data=$3, updated_at=now()", [String(id), uid || null, JSON.stringify(data)]);
}
async function tmOrdGet(id) { const { rows } = await pool.query("SELECT data FROM tm_ordini WHERE quote_id=$1", [String(id)]); return rows[0] ? rows[0].data : null; }
app.post("/api/arricchitore/preventivo", needAdmin, wrap(async (req, res) => {
  const uidTm = parseInt(process.env.TARGETMAIL_USER_ID || "", 10);
  const b = req.body || {}, f = b.filters || {};
  const ids = k => (Array.isArray(f[k]) ? f[k] : []).map(Number).filter(n => Number.isInteger(n) && n > 0).slice(0, 500);
  const reg = ids("regionIds"), zone = ids("zoneIds"), cat = ids("categoryIds");
  if (!reg.length && !zone.length) return res.status(400).json({ error: "Scegli almeno una regione" });
  const prod = TM_PRODOTTI[b.prodotto] ? b.prodotto : "verified";
  const and = [];
  if (reg.length) and.push({ regionId: { $in: reg } });
  if (zone.length) and.push({ zoneId: { $in: zone } });
  if (cat.length) and.push({ categoryId: { $in: cat } });
  // requisiti non filtrabili dall'API (tipo azienda, dipendenti, fatturato): vanno nella descrizione e si finalizzano a mano
  const x0 = b.extra || {}, num = v => v === "" || v == null || !Number.isFinite(+v) ? null : Math.max(0, Math.round(+v));
  const extra = { tipi: (Array.isArray(x0.tipi) ? x0.tipi : []).map(t => String(t).trim().slice(0, 40)).filter(Boolean).slice(0, 15), dipDa: num(x0.dipDa), dipA: num(x0.dipA), fatDa: num(x0.fatDa), fatA: num(x0.fatA) };
  const rng = (a, z, u) => a != null && z != null ? a + "-" + z + u : a != null ? "da " + a + u : z != null ? "fino a " + z + u : "";
  const reqTxt = [extra.tipi.length ? "Tipo: " + extra.tipi.join(", ") : "", rng(extra.dipDa, extra.dipA, "") ? "Dipendenti " + rng(extra.dipDa, extra.dipA, "") : "", rng(extra.fatDa, extra.fatA, " mila EUR") ? "Fatturato " + rng(extra.fatDa, extra.fatA, " mila EUR") : ""].filter(Boolean).join("; ");
  const descr = ((String(b.descr || "").trim() || "Lista da Ponte") + (reqTxt ? " | Requisiti: " + reqTxt : "")).slice(0, 400);
  // senza token di login: richiesta preparata in Ponte, da mandare e finalizzare a mano col fornitore
  if (!process.env.TARGETMAIL_JWT || !Number.isFinite(uidTm)) {
    const id = "man" + Date.now(), cnt = Number.isFinite(+b.conteggio) ? Math.round(+b.conteggio) : null;
    const testo = ["Richiesta lista aziende" + (Number.isFinite(uidTm) ? " (cliente " + uidTm + ")" : ""), "Target: " + (String(b.descr || "").trim() || "—"), "Prodotto: " + TM_PRODOTTI[prod],
      reqTxt ? "Requisiti: " + reqTxt : "", cnt != null ? "Aziende contate in Ponte: " + cnt : "", b.searchId ? "Ricerca audience: " + b.searchId : "",
      (() => { const x = pubExtra(f, {}), p = []; if (x.minEmployees != null || x.maxEmployees != null) p.push("dipendenti " + (x.minEmployees ?? "") + "-" + (x.maxEmployees ?? "")); if (x.minRevenue != null || x.maxRevenue != null) p.push("fatturato EUR " + (x.minRevenue ?? "") + "-" + (x.maxRevenue ?? "")); if (x.minLastBalanceYear) p.push("ultimo bilancio dal " + x.minLastBalanceYear); if (x.atecoCodes) p.push("ATECO " + x.atecoCodes.join(",")); return p.length ? "Filtri già contati: " + p.join("; ") : ""; })(),
      "Filtri (id): regioni " + (reg.join(",") || "—") + (zone.length ? "; province " + zone.join(",") : "") + "; settori " + (cat.join(",") || "tutti")].filter(Boolean).join("\n");
    const rec = { id, manuale: true, creato: new Date().toISOString(), by: "u" + req.user.id, prodotto: prod, dataProductCode: prod, descr, targetDescription: descr, extra: reqTxt ? extra : null, filtri: { regionIds: reg, zoneIds: zone, categoryIds: cat }, searchId: b.searchId || null, contactsCount: cnt, testo, pagato: false, pronto: false };
    await tmOrdSave(id, rec, req.user.id);
    logExt("Arricchitore", "Richiesta lista (a mano)", 0, true, { rif: descr });
    return res.json({ ok: true, ordine: rec });
  }
  try {
    const q = tmQ(await tmOrd("POST", "/quotes", { userId: uidTm, searchQuery: { $or: [{ $and: and }] }, dataProductCode: prod, targetDescription: descr }));
    if (!q.id) return res.status(502).json({ error: "L'Arricchitore non ha restituito il preventivo" });
    const rec = tmOrdRec({ creato: new Date().toISOString(), by: "u" + req.user.id, prodotto: prod, descr, extra: reqTxt ? extra : null, filtri: { regionIds: reg, zoneIds: zone, categoryIds: cat }, searchId: b.searchId || null }, q);
    await tmOrdSave(q.id, rec, req.user.id);
    logExt("Arricchitore", "Preventivo lista", 0, true, { rif: descr + (rec.contactsCount != null ? " · " + rec.contactsCount + " aziende" : "") + (rec.subtotal != null ? " · preventivo € " + (rec.subtotal / 100).toFixed(2) : "") });
    res.json({ ok: true, ordine: rec });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));
// richiesta a mano: l'admin segna l'acquisto fatto col fornitore (importo e aziende) per la spesa in Uso AI e crediti
app.post("/api/arricchitore/ordini/:id/manuale", needAdmin, wrap(async (req, res) => {
  const id = String(req.params.id || ""); const prev = await tmOrdGet(id); if (!prev || !prev.manuale) return res.status(404).json({ error: "Richiesta non trovata" });
  const euro = Number(String((req.body || {}).euro || "").replace(",", ".")), az = parseInt((req.body || {}).aziende, 10);
  if (!Number.isFinite(euro) || euro < 0) return res.status(400).json({ error: "Scrivi l'importo pagato" });
  const now = new Date().toISOString();
  const rec = Object.assign({}, prev, { pagato: true, purchasedAt: now, pagatoVisto: now, subtotal: Math.round(euro * 100), contactsCount: Number.isFinite(az) && az >= 0 ? az : prev.contactsCount });
  await tmOrdSave(id, rec);
  logExt("Arricchitore", "Lista comprata", 0, true, { uid: prev.by, euro, rif: (prev.descr || id) + " · " + (rec.contactsCount || 0) + " aziende · a mano" });
  res.json({ ok: true, ordine: rec });
}));
app.get("/api/arricchitore/ordini", needAdmin, wrap(async (req, res) => {
  const { rows } = await pool.query("SELECT data FROM tm_ordini ORDER BY at DESC LIMIT 100");
  res.json({ ordini: rows.map(r => r.data), attivo: !!(process.env.TARGETMAIL_JWT && process.env.TARGETMAIL_USER_ID), manuale: !process.env.TARGETMAIL_JWT });
}));
app.post("/api/arricchitore/ordini/:id/link", needAdmin, wrap(async (req, res) => {
  const id = String(req.params.id || ""); const prev = await tmOrdGet(id); if (!prev) return res.status(404).json({ error: "Preventivo non trovato in Ponte" });
  try {
    const j = await tmOrd("GET", "/quotes/" + encodeURIComponent(id) + "/purchase-link");
    const url = typeof j === "string" ? j.trim() : (j.url || j.link || j.purchaseUrl || j.purchaseLink || (j.data && (j.data.url || j.data.link)));
    if (!/^https:\/\//.test(String(url || ""))) return res.status(502).json({ error: "Link di acquisto non valido" });
    await tmOrdSave(id, Object.assign({}, prev, { linkAt: new Date().toISOString() }));
    res.json({ ok: true, url });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));
app.post("/api/arricchitore/ordini/:id/stato", needAdmin, wrap(async (req, res) => {
  const id = String(req.params.id || ""); const prev = await tmOrdGet(id); if (!prev) return res.status(404).json({ error: "Preventivo non trovato in Ponte" });
  try {
    const rec = tmOrdRec(prev, tmQ(await tmOrd("GET", "/quotes/" + encodeURIComponent(id))));
    rec.controllato = new Date().toISOString();
    if (rec.pagato && !prev.pagato) { rec.pagatoVisto = rec.controllato; logExt("Arricchitore", "Lista comprata", 0, true, { uid: prev.by, euro: (Number(rec.subtotal) || 0) / 100, rif: (rec.descr || rec.targetDescription || id) + " · " + (rec.contactsCount || 0) + " aziende" }); }
    await tmOrdSave(id, rec);
    res.json({ ok: true, ordine: rec });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));
app.get("/api/arricchitore/ordini/:id/csv", needAdmin, wrap(async (req, res) => {
  const id = String(req.params.id || ""); const prev = await tmOrdGet(id); if (!prev) return res.status(404).json({ error: "Preventivo non trovato in Ponte" });
  if (!prev.pronto || !prev.fileName) return res.status(409).json({ error: "Il file non è ancora pronto: controlla l'ordine più tardi" });
  const jwt = process.env.TARGETMAIL_JWT; if (!jwt) return res.status(503).json({ error: "Manca TARGETMAIL_JWT su Railway" });
  const r = await fetch(TM_ROOT + "/quotes/" + encodeURIComponent(id) + "/download/" + encodeURIComponent(prev.fileName), { headers: { Authorization: "Bearer " + jwt }, signal: AbortSignal.timeout(120000) });
  if (!r.ok) return res.status(r.status === 401 ? 502 : 400).json({ error: r.status === 401 ? "Token di login scaduto: rimettilo su Railway" : "Download non riuscito (" + r.status + ")" });
  const buf = Buffer.from(await r.arrayBuffer());
  await tmOrdSave(id, Object.assign({}, prev, { scaricato: new Date().toISOString() }));
  res.setHeader("Content-Type", "text/csv; charset=utf-8"); res.send(buf);
}));
app.post("/api/arricchitore/ordini/:id/importato", needAdmin, wrap(async (req, res) => {
  const id = String(req.params.id || ""); const prev = await tmOrdGet(id); if (!prev) return res.status(404).json({ error: "Preventivo non trovato" });
  const n = Math.max(0, parseInt((req.body || {}).n, 10) || 0);
  await tmOrdSave(id, Object.assign({}, prev, { importato: new Date().toISOString(), importatoDa: "u" + req.user.id, righe: n || prev.righe }));
  logExt("Arricchitore", "Lista importata in Ponte", 0, true, { rif: (prev.descr || prev.targetDescription || id) + (n ? " · " + n + " righe" : "") });
  res.json({ ok: true });
}));
app.get("/api/arricchitore/liste", needAdmin, wrap(async (req, res) => {
  try { res.json(await getTmListe()); } catch (e) { res.status(e.status || 502).json({ error: e.message }); }
}));
async function tmAudience(method, path, body) {
  if (!process.env.TARGETMAIL_API_KEY) throw aiErr("Arricchitore non attivo: manca la chiave TARGETMAIL_API_KEY su Railway", 503);
  const r = await fetch(TM_BASE + path, { method, headers: Object.assign({ Authorization: "Bearer " + process.env.TARGETMAIL_API_KEY, Accept: "application/json" }, body ? { "Content-Type": "application/json" } : {}), body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(110000) });
  const txt = await r.text(); let j = null; try { j = JSON.parse(txt); } catch (e) {}
  if (!r.ok) {
    const one = x => { if (typeof x === "string") return x; if (!x || typeof x !== "object") return ""; if (x.constraints) return Object.values(x.constraints).join(", ").replace(/must contain no more than (\d+) elements/, "al massimo $1 voci per volta"); if (Array.isArray(x.children) && x.children.length) return x.children.map(one).filter(Boolean).join(", "); return x.message || x.error || "richiesta non valida"; };
    const m = j ? (Array.isArray(j.message) ? j.message.map(one).join(", ") : one(j.message) || one(j.error)) : "";
    console.error("[arricchitore]", method, path, r.status, txt.slice(0, 300));
    const msg = r.status === 401 || r.status === 403 ? "Arricchitore: la chiave non è valida"
      : m === "AudienceSearchFilterRequired" ? "Scegli almeno una regione o un settore"
      : r.status >= 500 ? "L'Arricchitore non riesce a contare un pubblico così ampio: scegli almeno una regione e non tutte insieme (prova con meno regioni)"
      : "Arricchitore: " + (m || "errore " + r.status);
    throw aiErr(msg, r.status >= 500 ? 502 : r.status);
  }
  return j;
}
const idList = v => (Array.isArray(v) ? v : []).map(Number).filter(n => Number.isInteger(n) && n > 0).slice(0, 200);
// filtri aggiuntivi dell'Arricchitore (2026-12-07): dipendenti, fatturato (euro), ATECO esatti, anno dell'ultimo bilancio
function pubExtra(b, out) {
  const n = v => v === "" || v == null || !Number.isFinite(+v) ? null : Math.max(0, Math.round(+v));
  for (const k of ["minEmployees", "maxEmployees", "minRevenue", "maxRevenue", "minLastBalanceYear"]) { const v = n(b && b[k]); if (v != null) out[k] = v; }
  // ATECO: l'Arricchitore vuole i codici esatti senza punti (es. 561011, 6201): per ogni codice provo anche le varianti con e senza zeri finali
  const raw = Array.isArray(b && b.atecoCodes) ? b.atecoCodes : String((b && b.atecoCodes) || "").split(/[\s,;]+/);
  const set = new Set();
  for (const c of raw) { const d = String(c || "").replace(/\D/g, "").slice(0, 6); if (d.length < 2) continue; set.add(d);
    let t = d; while (t.length > 4 && t.endsWith("0")) { t = t.slice(0, -1); set.add(t); } if (d.length < 6) set.add(d.padEnd(6, "0")); if (d.length === 4) set.add(d + "0"); }
  if (set.size) out.atecoCodes = [...set].slice(0, 100);
  return out;
}
app.post("/api/arricchitore/pubblico", needAdmin, wrap(async (req, res) => {
  const b = req.body || {}, filters = {};
  for (const k of ["regionIds", "zoneIds", "categoryIds"]) { const l = idList(b[k]); if (l.length) filters[k] = l; }
  pubExtra(b, filters);
  if (!Object.keys(filters).length) return res.status(400).json({ error: "Scegli almeno una regione, provincia o settore" });
  const name = String(b.name || "").trim().slice(0, 160);
  try {
    const r = await tmAudience("POST", "/audience-searches", Object.assign(name ? { name } : {}, { filters }));
    const rec = { searchId: r.searchId, name: name || "", filters: r.filters || filters, totalCompanies: r.totalCompanies, coverage: r.coverage || {}, composition: r.composition || {}, countedAt: r.countedAt, by: req.user.id, byName: req.user.name || "", at: new Date().toISOString() };
    if (rec.searchId != null && !b.parte) await putDoc("pubblici", String(rec.searchId), rec);
    res.json(rec);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));
// ricerca grande spezzata dalla pagina in più conteggi (una regione per volta): qui si salva la somma
app.post("/api/arricchitore/pubblico-salva", needAdmin, wrap(async (req, res) => {
  const b = req.body || {}; const id = "m" + Date.now();
  const num = v => Math.max(0, Math.round(+v || 0));
  const comp = x => (Array.isArray(x) ? x : []).slice(0, 400).map(o => ({ id: o && o.id != null ? +o.id : null, companies: num(o && o.companies) }));
  const filters = {}; for (const k of ["regionIds", "zoneIds", "categoryIds"]) { const l = (Array.isArray((b.filters || {})[k]) ? b.filters[k] : []).map(Number).filter(n => Number.isInteger(n) && n > 0).slice(0, 400); if (l.length) filters[k] = l; }
  pubExtra(b.filters || {}, filters);
  const cv = b.coverage || {};
  const rec = { searchId: id, name: String(b.name || "").trim().slice(0, 160), filters, totalCompanies: num(b.totalCompanies), coverage: { email: num(cv.email), phone: num(cv.phone), website: num(cv.website) }, composition: { byProvince: comp((b.composition || {}).byProvince), bySector: comp((b.composition || {}).bySector) }, parts: (Array.isArray(b.parts) ? b.parts : []).slice(0, 200).map(String), countedAt: new Date().toISOString(), by: req.user.id, byName: req.user.name || "", at: new Date().toISOString() };
  await putDoc("pubblici", id, rec); res.json(rec);
}));
app.get("/api/arricchitore/pubblici", needAdmin, wrap(async (req, res) => {
  const { rows } = await pool.query("SELECT data FROM docs WHERE col='pubblici' AND NOT deleted ORDER BY updated_at DESC LIMIT 50");
  res.json({ ricerche: rows.map(r => r.data) });
}));
app.get("/api/arricchitore/pubblico/:id", needAdmin, wrap(async (req, res) => {
  const id = String(req.params.id);
  if (/^m\d{1,16}$/.test(id)) { const d = await getDoc("pubblici", id); return d ? res.json(d) : res.status(404).json({ error: "Ricerca non trovata" }); }
  if (!/^\d{1,12}$/.test(id)) return res.status(400).json({ error: "id" });
  try {
    const r = await tmAudience("GET", "/audience-searches/" + id);
    const old = (await getDoc("pubblici", id)) || {};
    const rec = Object.assign(old, { searchId: r.searchId, filters: r.filters, totalCompanies: r.totalCompanies, coverage: r.coverage || {}, composition: r.composition || {}, countedAt: r.countedAt });
    await putDoc("pubblici", id, rec); res.json(rec);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));
// verifica dal ponte (token bridge) che gli elenchi di zone e settori si leggano: solo conteggi ed esempi
app.get("/api/bridge/tm-liste", wrap(async (req, res) => {
  const t = (process.env.BRIDGE_TOKEN || "").trim(), got = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!t || got.length !== t.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(t))) return res.status(401).json({ error: "Token del ponte non valido" });
  try { const L = await getTmListe(); const o = {}; for (const [k, v] of Object.entries(L)) o[k] = { n: v.length, esempi: v.slice(0, 4) }; res.json(o); }
  catch (e) { res.status(502).json({ error: e.message }); }
}));
// prova della pre-qualifica dal ponte (token bridge): prepara e salva la pre-qualifica di un'azienda
app.post("/api/bridge/prequal-test", wrap(async (req, res) => {
  const t = (process.env.BRIDGE_TOKEN || "").trim(), got = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!t || got.length !== t.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(t))) return res.status(401).json({ error: "Token del ponte non valido" });
  const aid = String(req.query.aid || ""); if (!/^[A-Za-z0-9_\-.]{1,80}$/.test(aid)) return res.status(400).json({ error: "aid" });
  try { const p = await runPrequal(aid, null); res.json({ ok: true, provider: aiProvider(), prequal: p }); } catch (e) { res.status(e.status || 500).json({ error: e.message, provider: aiProvider() }); }
}));
// prova dei parametri TargetMail dal ponte (token bridge): risposta grezza accorciata, per adattare i nomi dei campi
app.get("/api/bridge/tm-probe", wrap(async (req, res) => {
  const t = (process.env.BRIDGE_TOKEN || "").trim(), got = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!t || got.length !== t.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(t))) return res.status(401).json({ error: "Token del ponte non valido" });
  const path = String(req.query.path || ""); if (!/^\/(search|enrich|it\/(start|name)|audience-searches(\/[A-Za-z0-9_-]{1,80})?|openapi\.json|reference)$/.test(path)) return res.status(400).json({ error: "path non ammesso" });
  const params = Object.assign({}, req.query); delete params.path; const body = params.body; delete params.body;
  if (!process.env.TARGETMAIL_API_KEY) return res.status(503).json({ error: "Manca TARGETMAIL_API_KEY" });
  const u = new URL(TM_BASE + path); for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
  const r = await fetch(u, { method: body ? "POST" : "GET", headers: Object.assign({ Authorization: "Bearer " + process.env.TARGETMAIL_API_KEY, Accept: "application/json" }, body ? { "Content-Type": "application/json" } : {}), body: body || undefined, signal: AbortSignal.timeout(75000) });
  res.json({ status: r.status, body: (await r.text()).slice(0, path === "/openapi.json" ? 400000 : 6000) });
}));
app.get("/api/arricchitore/search", needAdmin, wrap(async (req, res) => {
  const nome = String(req.query.nome || "").trim().slice(0, 120), comune = String(req.query.comune || "").trim().slice(0, 80);
  if (nome.length < 2) return res.status(400).json({ error: "Scrivi almeno due lettere del nome" });
  const [pn, pc] = (process.env.TARGETMAIL_SEARCH_PARAMS || "company,municipality").split(",");
  try {
    const raw = await tmGet("/search", { [pn]: nome, [pc]: comune });
    console.log("targetmail search", Object.keys(tmFlat(tmList(raw)[0] || {})).join(","));
    // aziende già in Ponte (stesso nome o stesso dominio)
    const { rows } = await pool.query("SELECT data FROM docs WHERE col='contatti' AND NOT deleted");
    const noti = new Map(); const nk = s => String(s || "").toLowerCase().replace(/\b(s\.?r\.?l\.?s?|s\.?p\.?a\.?|s\.?n\.?c\.?|s\.?a\.?s\.?|soc(ietà)? coop(erativa)?)\b/g, "").replace(/[^a-z0-9]/g, "");
    for (const r of rows) for (const c of (r.data.items || [])) if (c.aid) { if (c.az) noti.set("n:" + nk(c.az), c.aid); const d = tmDomain(c.web || ""); if (d) noti.set("d:" + d, c.aid); }
    const cmp = s => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z]/g, "");
    const lista = tmList(raw); if (comune) lista.sort((x, y) => (cmp(tmNorm(y).cit) === cmp(comune)) - (cmp(tmNorm(x).cit) === cmp(comune)));
    const out = lista.slice(0, 30).map(o => { const n = tmNorm(o); n.gia = noti.get("n:" + nk(n.nome)) || (n.web && noti.get("d:" + tmDomain(n.web))) || null; return n; }).filter(n => n.nome);
    res.json({ ok: true, risultati: out });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));

app.get("/api/imports", needAdmin, wrap(async (req, res) => {
  const { rows } = await pool.query("SELECT l.id,l.at,l.file,l.righe,l.esito,l.dettagli,u.name FROM import_log l LEFT JOIN users u ON u.id=l.user_id ORDER BY l.id DESC LIMIT 50");
  res.json(rows);
}));
app.post("/api/import", needAdmin, wrap(async (req, res) => {
  const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows.map(fixMojibakeDeep) : null;
  if (!rows || !rows.length) return res.status(400).json({ error: "Nessuna riga da importare" });
  // pagina aperta da prima dell'aggiornamento: raggrupperebbe le aziende in modo diverso dal server
  if (req.body.v !== 2) return res.status(409).json({ error: "Ponte è stato aggiornato: ricarica la pagina (Cmd+Maiusc+R) e rifai l'import" });
  const { rows: blocks } = await pool.query("SELECT id,data FROM docs WHERE col='contatti' AND NOT deleted ORDER BY id");
  const existing = []; blocks.forEach(b => existing.push(...(b.data.items || [])));
  let maxC = 0, maxA = 0; const aidByName = new Map(); const seen = new Set(); const exByKey = new Map();
  for (const c of existing) {
    maxC = Math.max(maxC, parseInt(String(c.id).replace(/\D/g, ""), 10) || 0);
    maxA = Math.max(maxA, parseInt(String(c.aid).replace(/\D/g, ""), 10) || 0);
    if (c.az) aidByName.set(c.az.trim().toLowerCase(), c.aid);
    seen.add(((c.em || "") + "|" + (c.n || "") + "|" + (c.c || "") + "|" + (c.az || "")).toLowerCase());
    exByKey.set(((c.em || "") + "|" + (c.n || "") + "|" + (c.c || "") + "|" + (c.az || "")).toLowerCase(), c);
  }
  const blockOf = new Map(); blocks.forEach(b => (b.data.items || []).forEach(c => blockOf.set(c, b)));
  const noAz = new Map(); for (const c of existing) if (!c.az) noAz.set(((c.em || "") + "|" + (c.n || "") + "|" + (c.c || "")).toLowerCase(), c);
  const histList = []; let histN = 0, ricN = 0;
  const oldAids = new Set(); const changedBlocks = new Set(); const fissoByAid = new Map(); let repaired = 0, filled = 0, telFilled = 0;
  const fresh = []; let skipped = 0;
  const { rows: urows } = await pool.query("SELECT id,username,attio_email FROM users WHERE active");
  const uidByEmail = new Map(); urows.forEach(u => { uidByEmail.set(u.username.toLowerCase(), "u" + u.id); if (u.attio_email) uidByEmail.set(u.attio_email.toLowerCase(), "u" + u.id); });
  const assignAll = req.body.assignTo || null;
  const impCamp = String(req.body.campagna || "").slice(0, 60); // campagna di tutto il file (facoltativa)
  if (assignAll && !(await validUid(assignAll))) return res.status(400).json({ error: "Utente da assegnare non valido" });
  const assignByAid = new Map(); const unknownOwners = new Set();
  const OWNER_COLS = ["assegnato a", "assegnata a", "assigned to", "owner", "sdr"];
  // Scelte fatte nell'import guidato: nome azienda (minuscolo) -> utente. Hanno la precedenza su tutto.
  const chosen = new Map();
  const abc = (req.body.assignByCompany && typeof req.body.assignByCompany === "object") ? req.body.assignByCompany : {};
  // Il valore può essere solo l'utente ("u3") oppure {uid, campagna, momento, giorno}: in quel caso nasce anche il task del giorno per il BDR
  const planByKey = new Map(); const okUid = new Map();
  // Ogni campo è facoltativo: BDR, giorno, orario e campagna possono mancare
  for (const [k, v] of Object.entries(abc)) {
    const uid = (v && typeof v === "object" ? v.uid : v) || null;
    if (uid) {
      if (!okUid.has(uid)) okUid.set(uid, await validUid(uid));
      if (!okUid.get(uid)) continue;
    }
    const key = String(k).trim().toLowerCase();
    if (uid) chosen.set(key, uid);
    if (v && typeof v === "object") {
      const plan = {
        giorno: /^\d{4}-\d{2}-\d{2}$/.test(String(v.giorno || "")) ? v.giorno : "",
        momento: ["mattina", "pomeriggio"].includes(v.momento) ? v.momento : "",
        campagna: String(v.campagna || "").slice(0, 60),
      };
      if (plan.giorno || plan.momento || plan.campagna) planByKey.set(key, plan);
    }
  }
  const planByAid = new Map(); const nameByAid = new Map();
  for (const r of rows) {
    const c = {
      n: pick(r, ["first name", "nome"]), c: pick(r, ["last name", "cognome"]), t: pick(r, ["title", "ruolo"]),
      az: pick(r, ["company name for emails", "company name", "company", "azienda", "nome azienda", "ragione sociale", "società", "societa", "organization", "organization name", "organisation", "account", "account name", "impresa", "ditta"]), em: pick(r, ["email", "e-mail", "mail"]),
      sen: pick(r, ["seniority"]), dep: pick(r, ["departments", "dipartimento", "reparto"]), sub: pick(r, ["sub departments"]),
      tel: pick(r, ["mobile phone", "cellulare", "mobile", "phone", "telefono", "telefono cellulare", "cell", "cellulare referente", "numero cellulare", "mobile number", "work direct phone", "direct phone", "telefono diretto"]), set: pick(r, ["industry", "settore", "categoria merceologica"]),
      li: pick(r, ["person linkedin url", "linkedin referente", "linkedin"]), web: pick(r, ["website", "sito", "sito web"]), lia: pick(r, ["company linkedin url", "linkedin azienda"]),
      ind: pick(r, ["address", "indirizzo"]), cit: pick(r, ["city", "città", "citta"]),
    };
    // Excel: via l'apostrofo iniziale che forza il testo ('+39…, '+ ADD DESIGN)
    for (const k of Object.keys(c)) if (typeof c[k] === "string") c[k] = c[k].replace(/^'+/, "").trim();
    const regione = pick(r, ["regione", "region", "state"]);
    const fissoAz = pick(r, ["recapito telefonico", "telefono azienda", "company phone", "corporate phone"]).replace(/^'+/, "").trim();
    const realAz = !!c.az;
    const hist = { nota: pick(r, ["note", "notes", "nota"]).slice(0, 4000), azione: pick(r, ["azione futura", "esito", "next action"]), data: pick(r, ["data azione futura", "data richiamo", "next action date"]) };
    const hasHist = !!(hist.nota || hist.azione);
    const az2 = pick(r, ["company name"]); if (az2) c.az = az2;
    // Senza azienda: dominio dell'email aziendale, altrimenti il contatto fa azienda a sé (niente mucchio unico "Senza azienda")
    if (!c.az && (c.n || c.c || c.em)) { const dom = (c.em || "").toLowerCase().split("@")[1] || ""; c.az = dom && !/^(gmail|googlemail|yahoo|hotmail|outlook|live|msn|icloud|me|libero|virgilio|alice|tin|tiscali|fastwebnet|email|inwind|aruba|pec|legalmail|tim)\./i.test(dom) ? dom : ([c.n, c.c].filter(Boolean).join(" ") || c.em || "Contatto") + " (senza azienda)"; }
    const dip = parseInt(pick(r, ["# employees", "employees", "dipendenti"]), 10); if (Number.isFinite(dip)) c.dip = dip;
    if (!c.n && !c.c && !c.az) { skipped++; continue; }
    // Contatto già importato senza azienda (colonna non riconosciuta): lo sistemo sul posto, tenendo id e attività
    const k2 = ((c.em || "") + "|" + (c.n || "") + "|" + (c.c || "")).toLowerCase();
    const fix = realAz && noAz.get(k2);
    if (fix) {
      noAz.delete(k2); oldAids.add(fix.aid);
      const nk0 = c.az.trim().toLowerCase();
      if (!aidByName.has(nk0)) { maxA++; aidByName.set(nk0, "a" + String(maxA).padStart(4, "0")); }
      for (const k of Object.keys(c)) if (c[k] !== "" && c[k] != null) fix[k] = c[k];
      fix.aid = aidByName.get(nk0);
      const loc0 = (fix.ind || "") + " " + (fix.cit || "") + " " + regione; fix.reg = SICILIA.test(loc0) ? "Sicilia" : SARDEGNA.test(loc0) ? "Sardegna" : "Altro";
      if (fissoAz && !fissoByAid.has(fix.aid)) fissoByAid.set(fix.aid, fissoAz);
      changedBlocks.add(blockOf.get(fix)); repaired++;
      if (hasHist) histList.push({ c: fix, h: hist });
      if (planByKey.has(nk0)) { planByAid.set(fix.aid, planByKey.get(nk0)); nameByAid.set(fix.aid, c.az); }
      if (chosen.has(nk0)) assignByAid.set(fix.aid, chosen.get(nk0));
      else if (assignAll && !assignByAid.has(fix.aid)) assignByAid.set(fix.aid, assignAll);
      seen.add((k2 + "|" + nk0));
      continue;
    }
    const key = ((c.em || "") + "|" + (c.n || "") + "|" + (c.c || "") + "|" + (c.az || "")).toLowerCase();
    if (seen.has(key)) {
      // Contatto già presente: se il file indica a chi assegnare l'azienda, aggiorna solo l'assegnazione
      skipped++;
      // reimport dello stesso file: note, azioni future e richiami che mancano si aggiungono al contatto che c'è già (senza doppioni)
      const exC = exByKey.get(key); if (exC && hasHist) histList.push({ c: exC, h: hist });
      // reimport: i campi vuoti del contatto che c'è già (es. cellulare non importato la prima volta) si riempiono dal file, senza toccare quelli pieni
      if (exC) { let ch = false; for (const f of ["tel", "em", "t", "li", "sen", "dep", "set", "web", "lia", "ind", "cit"]) if (c[f] && !exC[f]) { exC[f] = f === "tel" ? c[f].replace(/^'/, "") : c[f]; ch = true; if (f === "tel") telFilled++; } if (ch && blockOf.get(exC)) { changedBlocks.add(blockOf.get(exC)); filled++; } }
      const oe = pick(r, OWNER_COLS).toLowerCase();
      const exKey = (c.az || "Senza azienda").trim().toLowerCase();
      const ex = aidByName.get(exKey);
      if (ex && planByKey.has(exKey)) { planByAid.set(ex, planByKey.get(exKey)); nameByAid.set(ex, c.az || "Senza azienda"); }
      if (ex && chosen.has(exKey)) assignByAid.set(ex, chosen.get(exKey));
      else if (ex && oe && uidByEmail.has(oe)) assignByAid.set(ex, uidByEmail.get(oe));
      else if (ex && oe) unknownOwners.add(oe);
      else if (ex && assignAll && !assignByAid.has(ex)) assignByAid.set(ex, assignAll);
      continue;
    } seen.add(key);
    const loc = (c.ind || "") + " " + (c.cit || "") + " " + regione;
    c.reg = SICILIA.test(loc) ? "Sicilia" : SARDEGNA.test(loc) ? "Sardegna" : "Altro";
    if (c.tel) c.tel = c.tel.replace(/^'/, "");
    if (c.web && !/^https?:\/\//i.test(c.web)) c.web = "https://" + c.web;
    const nk = (c.az || "Senza azienda").trim().toLowerCase();
    if (!aidByName.has(nk)) { maxA++; aidByName.set(nk, "a" + String(maxA).padStart(4, "0")); }
    c.aid = aidByName.get(nk);
    if (fissoAz && !fissoByAid.has(c.aid)) fissoByAid.set(c.aid, fissoAz);
    if (planByKey.has(nk)) { planByAid.set(c.aid, planByKey.get(nk)); nameByAid.set(c.aid, c.az || "Senza azienda"); }
    if (chosen.has(nk)) { assignByAid.set(c.aid, chosen.get(nk)); }
    else {
    const ownerEmail = pick(r, OWNER_COLS).toLowerCase();
    if (ownerEmail) { if (uidByEmail.has(ownerEmail)) assignByAid.set(c.aid, uidByEmail.get(ownerEmail)); else unknownOwners.add(ownerEmail); }
    else if (assignAll && !assignByAid.has(c.aid)) assignByAid.set(c.aid, assignAll);
    }
    maxC++; c.id = "c" + String(maxC).padStart(4, "0");
    for (const k of Object.keys(c)) if (c[k] === "") delete c[k];
    fresh.push(c);
    if (hasHist) histList.push({ c, h: hist });
  }
  // Guardrail: senza conferma l'import non cambia il BDR di un'azienda già assegnata né le aggiunge una campagna
  if (!req.body.confermaConflitti) {
    const { rows: ex } = await pool.query("SELECT id, data->>'uid' uid, data->>'campagna' n FROM docs WHERE col='assegna' AND NOT deleted AND id LIKE '%@%'");
    const byA = new Map(); for (const r of ex) { const [a, k] = r.id.split("@"); if (!byA.has(a)) byA.set(a, []); byA.get(a).push({ k, uid: r.uid, n: r.n || k }); }
    const conf = [];
    for (const [aid, uid] of assignByAid) {
      const L = byA.get(aid); if (!L || !uid) continue;
      const camp = slugC((planByAid.get(aid) || {}).campagna || impCamp || (new Set(L.map(x => x.n)).size === 1 ? L[0].n : "Generale")) + ":" + uid;
      if (!L.some(x => x.k === camp)) conf.push(nameByAid.get(aid) || (existing.find(c => c.aid === aid) || {}).az || aid);
    }
    if (conf.length) return res.status(409).json({ error: "L'import aggiungerebbe un BDR o una campagna a " + conf.length + " aziende già assegnate (" + conf.slice(0, 5).join(", ") + (conf.length > 5 ? "…" : "") + "). Ricarica la pagina e conferma nel riquadro Attenzione.", conflitti: conf.slice(0, 50) });
  }
  // Guardrail: note/richiami dal file per un'azienda con più BDR, senza BDR scelto → non si sa di chi sono: stop
  {
    const { rows: ex2 } = await pool.query("SELECT split_part(id,'@',1) a, count(*)::int n FROM docs WHERE col='assegna' AND NOT deleted AND id LIKE '%@%' GROUP BY 1 HAVING count(*)>1");
    const multi = new Set(ex2.map(r => r.a)); const amb = new Set();
    for (const { c } of histList) if (multi.has(c.aid) && !assignByAid.has(c.aid)) amb.add(c.az || c.aid);
    if (amb.size) return res.status(409).json({ error: [...amb].length + " aziende hanno note o richiami nel file ma più BDR in Ponte (" + [...amb].slice(0, 5).join(", ") + (amb.size > 5 ? "…" : "") + "): scegli il BDR per queste aziende e importa di nuovo.", ambigue: [...amb].slice(0, 50) });
  }
  // Riempie l'ultimo blocco e poi crea blocchi nuovi da 100
  const newTasks = []; let taskCount = 0;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const b of changedBlocks) await putDoc("contatti", b.id, { items: b.data.items, n: b.data.items.length }, client);
    // Le vecchie aziende finte "Senza azienda" rimaste vuote: via assegnazione, scheda e task "Chiamare…" ancora aperti
    const stillUsed = new Set(existing.map(c => c.aid));
    let cleaned = 0;
    for (const aid of oldAids) {
      if (stillUsed.has(aid)) continue;
      for (const col of ["assegna", "aziende"]) await client.query("UPDATE docs SET deleted=true, data='{}'::jsonb, seq=nextval('docs_seq'), updated_at=now() WHERE col=$1 AND (id=$2 OR id LIKE $3) AND NOT deleted", [col, aid, aid + "@%"]);
      cleaned += (await client.query("UPDATE docs SET deleted=true, data='{}'::jsonb, seq=nextval('docs_seq'), updated_at=now() WHERE col='task' AND NOT deleted AND data->>'aid'=$1 AND COALESCE(data->>'fatto','false')<>'true'", [aid])).rowCount;
    }
    // Fisso aziendale dal file (solo se l'azienda non ne ha già uno)
    for (const [aid, f] of fissoByAid) {
      const { rows: ar } = await client.query("SELECT data FROM docs WHERE col='aziende' AND id=$1 AND NOT deleted", [aid]);
      const prevA = ar[0] ? ar[0].data : null;
      if (prevA && prevA.fisso) continue;
      await putDoc("aziende", aid, Object.assign({ aid, storico: [], esito: "", chiamate: 0, ultimo: "", by: null }, prevA || {}, { fisso: f.slice(0, 40) }), client);
    }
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
    // campagna dell'azienda in questo import: quella scelta, altrimenti quella del file, altrimenti l'unica che l'azienda ha già
    const exCamps = new Map(); for (const r of (await client.query("SELECT id, data->>'campagna' n FROM docs WHERE col='assegna' AND NOT deleted AND id LIKE '%@%'")).rows) { const [a, k] = r.id.split("@"); if (!exCamps.has(a)) exCamps.set(a, []); exCamps.get(a).push({ k, n: r.n || k }); }
    const campNameImp = aid => (planByAid.get(aid) || {}).campagna || impCamp || (new Set((exCamps.get(aid) || []).map(x => x.n)).size === 1 ? exCamps.get(aid)[0].n : "Generale");
    const campImp = aid => slugC(campNameImp(aid));
    const byUid = new Map(); for (const [aid, uid] of assignByAid) { if (planByAid.has(aid)) continue; if (!byUid.has(uid)) byUid.set(uid, []); byUid.get(uid).push(aid); }
    for (const [uid, aids] of byUid) for (const aid of aids) await assignMany([aid], uid, "u" + req.user.id, client, { campagna: campNameImp(aid) });
    // Aziende con campagna, giorno e momento: assegnazione + task "Chiamare <azienda>" per il BDR in quel giorno
    const by = "u" + req.user.id, now = new Date().toISOString();
    for (const [aid, plan] of planByAid) {
      // senza BDR scelto: tiene l'assegnazione che l'azienda ha già (o la lascia libera) e salva solo il piano
      let uid = assignByAid.get(aid) || null;
      const pcampagna = plan.campagna || impCamp || "Generale", pcamp = slugC(pcampagna);
      if (!uid) { const { rows: ar } = await client.query("SELECT data FROM docs WHERE col='assegna' AND id LIKE $1 AND NOT deleted ORDER BY id LIMIT 1", [aid + "@" + pcamp + ":%"]); uid = (ar[0] && ar[0].data.uid) || null; }
      if (!uid) continue; // senza BDR non c'è una vista da creare
      const slot = pcamp + ":" + uid;
      await putDoc("assegna", aid + "@" + slot, Object.assign({ uid, at: now, by }, plan, { aid, camp: slot, campagna: pcampagna }), client);
      if (!plan.giorno) continue;
      const { rows: chk } = await client.query("SELECT data->>'esito' AS e FROM docs WHERE col='aziende' AND id=$1 AND NOT deleted", [aid + "@" + slot]);
      if (chk[0] && chk[0].e === "chiusa") continue; // azienda chiusa per questo BDR e campagna: non si ripropone
      let tid = "imp_" + aid + "_" + plan.giorno.replace(/-/g, "") + (pcamp === "generale" ? "" : "_" + pcamp);
      let { rows: tr } = await client.query("SELECT data FROM docs WHERE col='task' AND id=$1 AND NOT deleted", [tid]);
      if (tr[0] && tr[0].data.by !== uid) { tid += "_" + uid; tr = (await client.query("SELECT data FROM docs WHERE col='task' AND id=$1 AND NOT deleted", [tid])).rows; }
      const prev = tr[0] ? tr[0].data : null;
      if (prev && prev.fatto) continue;
      const task = { tipo: "azienda", noAttio: true, testo: "Chiamare " + nameByAid.get(aid), giorno: plan.giorno, ora: "", momento: plan.momento, campagna: pcamp === "generale" ? "" : pcampagna, fatto: false, by: uid, assegnatoDa: by, creato: (prev && prev.creato) || now, aid, import: true };
      await putDoc("task", tid, task, client); taskCount++;
      if (!prev) newTasks.push({ tid, task, uid });
    }
    // Storico dal file: "Note" diventa una nota del contatto, "Azione futura" il suo esito, "Data azione futura" il richiamo (con task per il BDR)
    const uidOfAid = async aid => { if (assignByAid.has(aid)) return assignByAid.get(aid); const { rows: ar } = await client.query("SELECT data FROM docs WHERE col='assegna' AND id=$1 AND NOT deleted", [aid + "@" + campImp(aid)]); if (ar[0]) return ar[0].data.uid || null; const { rows: a2 } = await client.query("SELECT data FROM docs WHERE col='assegna' AND id LIKE $1 AND NOT deleted ORDER BY id LIMIT 1", [aid + "@" + campImp(aid) + ":%"]); return (a2[0] && a2[0].data.uid) || null; };
    for (const { c, h } of histList) {
      const az = h.azione.toLowerCase();
      const esito = /richiam|ricontatt|call ?back/.test(az) ? "ric" : /referente|non è lui|wrong person/.test(az) ? "nref" : /numero errato|errato|wrong number/.test(az) ? "err" : /privat/.test(az) ? "priv" : /linkedin|linked in/.test(az) ? "li" : /non interess|not interest/.test(az) ? "no" : /demo/.test(az) ? "demo" : /target/.test(az) ? "nt" : /non risponde|no answer|squilla/.test(az) ? "ric" : /interess/.test(az) ? "int" : "";
      const noTarget = /target/.test(az);
      const when = parseImportDate(h.data);
      const hcamp = campImp(c.aid), hcName = campNameImp(c.aid), huid = (await uidOfAid(c.aid)) || by, hc = hcamp + ":" + huid;
      const { rows: sr } = await client.query("SELECT data FROM docs WHERE col='stato' AND id=$1 AND NOT deleted", [c.id + "@" + hc]);
      const prevS = sr[0] ? sr[0].data : {};
      const storico = (prevS.storico || []).slice();
      const gia = storico.some(e => e.imp && (e.azione || "") === h.azione && (e.nota === (h.nota || undefined) || (!h.nota && e.nota === "Azione futura: " + h.azione))); // già importato: solo il task, se manca
      if (!gia) {
      const ev = { at: now, by, tipo: esito ? "feedback" : "nota", imp: true };
      if (h.nota) ev.nota = h.nota; if (h.azione) ev.azione = h.azione; if (esito) ev.esito = esito;
      if (esito === "ric" && when.giorno) ev.richiamo = when.giorno;
      if (!ev.nota && !ev.esito) ev.nota = "Azione futura: " + h.azione;
      storico.push(ev);
      const doc = Object.assign({ cid: c.id, aid: c.aid, camp: hc, bucket: (parseInt(String(c.id).replace(/\D/g, ""), 10) || 0) % 4, esito: "", tentativi: 0, ultimo: "", by: null, richiamo: "", noCamp: {}, soppresso: false }, prevS, { storico });
      if (esito) { doc.esito = esito; doc.richiamo = esito === "ric" ? (when.giorno || "") : ""; }
      if (!doc.ultimo) { doc.ultimo = now; doc.by = by; }
      await putDoc("stato", c.id + "@" + hc, doc, client); histN++;
      if (noTarget) {
        const { rows: ar } = await client.query("SELECT data FROM docs WHERE col='aziende' AND id=$1 AND NOT deleted", [c.aid + "@" + hc]);
        const pa = ar[0] ? ar[0].data : { aid: c.aid, camp: hc, storico: [], esito: "", chiamate: 0, ultimo: "", by: null };
        if (pa.esito !== "nt") await putDoc("aziende", c.aid + "@" + hc, Object.assign({}, pa, { esito: "nt", storico: (pa.storico || []).concat([{ at: now, by, tipo: "feedback", esito: "nt", imp: true, nota: "Dal file: " + h.azione + (h.nota ? " · " + h.nota.slice(0, 300) : "") }]), ultimo: pa.ultimo || now }), client);
      }
      }
      // Azione futura con una data: task sul contatto (al BDR dell'azienda, o a chi importa se è libera); non per gli esiti chiusi
      if (when.giorno && (h.azione || h.nota) && !["no", "nt", "nref", "err", "priv"].includes(esito)) {
        const uid = huid;
        let tid = (esito === "ric" ? "impric_" : "impaz_") + c.id + "_" + when.giorno.replace(/-/g, "") + (hcamp === "generale" ? "" : "_" + hcamp);
        let { rows: tr } = await client.query("SELECT data->>'by' b FROM docs WHERE col='task' AND id=$1", [tid]);
        if (tr[0] && tr[0].b !== uid) { tid += "_" + uid; tr = (await client.query("SELECT data->>'by' b FROM docs WHERE col='task' AND id=$1", [tid])).rows; }
        if (tr[0]) continue;
        const nomeC = [c.n, c.c].filter(Boolean).join(" ") || c.em || "contatto";
        const testo = esito === "ric" || !h.azione ? "Richiamare " + nomeC : h.azione.slice(0, 120) + " · " + nomeC;
        await putDoc("task", tid, { tipo: esito === "ric" || !h.azione ? "richiama" : "", testo: (testo + (c.az ? " · " + c.az : "")).slice(0, 300), nota: h.nota ? h.nota.slice(0, 1000) : "", giorno: when.giorno, ora: when.ora, momento: when.ora && when.ora >= "13:00" ? "pomeriggio" : "mattina", campagna: hcamp === "generale" ? "" : hcName, fatto: false, by: uid, assegnatoDa: by, creato: now, aid: c.aid, cid: c.id, noAttio: true, import: true }, client);
        ricN++;
      }
    }
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  // I task nuovi vanno anche su Attio, assegnati al BDR
  if (newTasks.length) {
    const { rows: us } = await pool.query("SELECT id,name,username,attio_email FROM users");
    const byId = new Map(us.map(u => ["u" + u.id, { name: u.name, attio_email: u.attio_email || (u.username.includes("@") ? u.username : null) }]));
    for (const t of newTasks) attio.onWrite({ col: "task", id: t.tid, prev: null, next: t.task, user: byId.get(t.uid) || null }).catch(e => console.error("attio enqueue", e.message));
  }
  // storico degli import (Admin › Importa contatti): file, chi, quando, numeri e a chi è andato cosa
  const esitoImp = { imported: fresh.length, repaired, completati: filled, cellulariAggiunti: telFilled, storico: histN, richiami: ricN, skipped, companies: new Set(fresh.map(c => c.aid)).size, assigned: assignByAid.size, tasks: taskCount };
  const perSdr = {}; for (const [aid, uid] of assignByAid) { const k = uid + "|" + ((planByAid.get(aid) || {}).campagna || impCamp || ""); perSdr[k] = (perSdr[k] || 0) + 1; }
  await pool.query("INSERT INTO import_log(user_id,file,righe,esito,dettagli) VALUES($1,$2,$3,$4,$5)", [req.user.id, String(req.body.file || "").slice(0, 200), rows.length, JSON.stringify(esitoImp), JSON.stringify({ perSdr })]).catch(e => console.error("import_log", e.message));
  res.json({ ok: true, imported: fresh.length, repaired, completati: filled, cellulariAggiunti: telFilled, storico: histN, richiami: ricN, skipped, companies: new Set(fresh.map(c => c.aid)).size, assigned: assignByAid.size, tasks: taskCount, unknownOwners: [...unknownOwners].slice(0, 10) });
}));

// ---------- Ponte Attio via connettore (senza chiave API) ----------
const phoneApi = require("./phone")({ app, pool, wrap, needUser });
require("./apollo")({ app, pool, wrap, needUser, needAdmin, putDoc, domainForApollo, logExt, bdgCheck });
const calllogApi = require("./calllog")({ app, pool, wrap, putDoc, tooMany, fail });
const pauseApi = require("./pause")({ app, pool, wrap, needAdmin, putDoc });
const bridgeApi = require("./bridge")({ app, pool, putDoc, wrap, romeToISO: attio._romeToISO, ensureAzContatto, assignMany: async (aids, uid, by, campagna) => { const plan = (campagna && typeof campagna === "object") ? campagna : { campagna }; const c = await pool.connect(); try { await c.query("BEGIN"); await assignMany(aids, uid, by, c, plan); await c.query("COMMIT"); } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); } } });

// Esito della demo dato dal BDR su Ponte (resta accanto allo stato che arriva da Attio) e va su Attio come nota sul deal
const ESITI_DEMO = { confermata: "Confermata col cliente", fatta: "Demo fatta", noshow: "No show", riprogrammare: "Da riprogrammare", annullata: "Annullata dal cliente" };
app.post("/api/demo/esito", needUser, wrap(async (req, res) => {
  const b = req.body || {}; const id = String(b.id || ""); const esito = String(b.esito || ""); const nota = String(b.nota || "").trim().slice(0, 2000);
  if (!validId(id) || !ESITI_DEMO[esito]) return res.status(400).json({ error: "Esito non valido" });
  if (!nota) return res.status(400).json({ error: "La nota è obbligatoria" });
  const uid = "u" + req.user.id;
  const client = await pool.connect(); let prev, next;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("SELECT data FROM docs WHERE col='demo' AND id=$1 AND NOT deleted FOR UPDATE", [id]);
    if (!rows[0]) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Demo non trovata" }); }
    prev = rows[0].data;
    if (!isAdminRole(req.user.role)) { await client.query("ROLLBACK"); return res.status(403).json({ error: "L'esito della demo lo danno gli AE" }); }
    const at = new Date().toISOString();
    const ev = { esito, nota, at, by: uid };
    next = Object.assign({}, prev, { esitoSdr: esito, esitoSdrAt: at, esitoSdrBy: uid, esitiSdr: (Array.isArray(prev.esitiSdr) ? prev.esitiSdr : []).concat([ev]).slice(-30) });
    await putDoc("demo", id, next, client);
    // no show o da riprogrammare: task di recupero per il BDR della demo (o per chi esita)
    if (esito === "noshow" || esito === "riprogrammare") {
      const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(at));
      const tid = "dsdr_" + id + "_" + day.replace(/-/g, "");
      const ex = await client.query("SELECT 1 FROM docs WHERE col='task' AND id=$1", [tid]);
      if (!ex.rows[0]) await putDoc("task", tid, { tipo: "noshow", testo: (esito === "noshow" ? "No show: riprogrammare la demo · " : "Demo da riprogrammare · ") + (prev.azienda || prev.nome || ""), giorno: day, ora: "", momento: "mattina", campagna: (prev.prodotti || [])[0] || "", fatto: false, by: prev.sdr || uid, creato: at, aid: prev.aid || null, cid: prev.cid || null, noAttio: true, origine: "demo", url: prev.url || "" }, client);
    }
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; } finally { client.release(); }
  attio.onWrite({ col: "demo", id, prev, next, user: req.user }).catch(e => console.error("attio enqueue", e.message));
  res.json({ ok: true });
}));
// AE/admin: task di recupero per chi ha preso la demo (o un altro BDR), es. dopo un no show
app.post("/api/demo/task", needAdmin, wrap(async (req, res) => {
  const b = req.body || {}; const id = String(b.id || ""); const uid = String(b.uid || ""); const giorno = String(b.giorno || ""); const ora = String(b.ora || ""); const testo = String(b.testo || "").trim().slice(0, 300);
  if (!validId(id) || !/^u\d+$/.test(uid) || !/^\d{4}-\d{2}-\d{2}$/.test(giorno) || !/^(\d{2}:\d{2})?$/.test(ora) || !testo) return res.status(400).json({ error: "Dati non validi" });
  const { rows } = await pool.query("SELECT data FROM docs WHERE col='demo' AND id=$1 AND NOT deleted", [id]);
  if (!rows[0]) return res.status(404).json({ error: "Demo non trovata" });
  const { rows: u } = await pool.query("SELECT 1 FROM users WHERE id=$1 AND active", [+uid.slice(1)]);
  if (!u[0]) return res.status(400).json({ error: "Utente non trovato" });
  const d = rows[0].data; const at = new Date().toISOString();
  const tid = "drec_" + id.slice(0, 60) + "_" + Date.now().toString(36);
  await putDoc("task", tid, { tipo: "noshow", testo, giorno, ora, momento: ora && ora >= "13:00" ? "pomeriggio" : (ora ? "mattina" : "giornata"), campagna: (d.prodotti || [])[0] || "", fatto: false, by: uid, assegnatoDa: "u" + req.user.id, creato: at, aid: d.aid || null, cid: d.cid || null, demo: id, noAttio: true, origine: "demo", url: d.url || "" });
  res.json({ ok: true, id: tid });
}));
app.get("/api/bridge/status", needAdmin, wrap(async (req, res) => res.json(await bridgeApi.status())));

// ---------- Attio (admin) ----------
app.get("/api/attio/status", needAdmin, wrap(async (req, res) => res.json(await attio.status())));
app.post("/api/attio/test", needAdmin, wrap(async (req, res) => res.json(await attio.test())));
app.post("/api/attio/retry", needAdmin, wrap(async (req, res) => { await pool.query("UPDATE attio_queue SET status='pending',attempts=0,run_after=now() WHERE status='failed'"); res.json({ ok: true }); }));

// ---------- pagine ----------
const pub = path.join(__dirname, "public");
app.get("/imposta-password", (req, res) => res.sendFile(path.join(pub, "password.html")));
app.get("/login", (req, res) => req.user ? res.redirect("/") : res.sendFile(path.join(pub, "login.html")));
app.get("/telefono", (req, res) => req.user ? res.sendFile(path.join(pub, "telefono.html")) : res.redirect("/login?dopo=telefono"));
app.get("/sw.js", (req, res) => { res.setHeader("Cache-Control", "no-cache"); res.setHeader("Service-Worker-Allowed", "/"); res.sendFile(path.join(pub, "sw.js")); });
app.get("/", (req, res) => { res.setHeader("Cache-Control", "no-cache"); req.user ? res.sendFile(path.join(pub, "index.html")) : res.redirect("/login"); });
app.use(express.static(pub, { index: false, maxAge: "5m", setHeaders: (res, p) => { if (/\.(html|js)$/.test(p)) res.setHeader("Cache-Control", "no-cache"); if (p.endsWith(".apk")) res.setHeader("Content-Disposition", "attachment; filename=\"ponte-chiamate.apk\""); } }));
app.use((err, req, res, next) => { console.error(err); res.status(err.status && err.status < 600 ? err.status : 500).json({ error: err.status ? err.message : "Errore del server" }); });
app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: "Errore del server" }); });

// Correzioni una tantum sui dati, ognuna eseguita una sola volta (segnata in meta)
async function oneTimeFixes() {
  // 2026-12-03: su richiesta del titolare, le aziende assegnate al suo account passano a Denise Guerrera
  const key = "fix_assegna_titolare_a_denise_20261203";
  const done = await pool.query("SELECT 1 FROM meta WHERE key=$1", [key]);
  if (done.rows[0]) return assignAllToDenise();
  const u = await pool.query("SELECT id,username FROM users WHERE lower(username) IN ('erricopaolo78@gmail.com','denise.guerrera@positivegroup.com')");
  const src = u.rows.find(r => r.username.toLowerCase() === "erricopaolo78@gmail.com"), dst = u.rows.find(r => r.username.toLowerCase() === "denise.guerrera@positivegroup.com");
  if (!src || !dst) { console.log("fix assegnazioni: utenti non trovati, salto"); return assignAllToDenise(); }
  const client = await pool.connect(); let n = 0;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("SELECT id,data FROM docs WHERE col='assegna' AND NOT deleted AND data->>'uid'=$1", ["u" + src.id]);
    for (const r of rows) { await putDoc("assegna", r.id, Object.assign({}, r.data, { uid: "u" + dst.id, at: new Date().toISOString(), by: "u" + src.id }), client); n++; }
    await client.query("INSERT INTO meta(key,value) VALUES($1,$2)", [key, JSON.stringify({ n, at: new Date().toISOString() })]);
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  console.log("fix assegnazioni: " + n + " aziende passate a " + dst.username);
  await assignAllToDenise();
}
// 2026-12-03 (dopo): su richiesta del titolare TUTTE le aziende (e quindi i loro contatti), anche quelle libere o di altri BDR, vanno a Denise Guerrera
async function assignAllToDenise() {
  const key = "fix_tutte_a_denise_20261203";
  if ((await pool.query("SELECT 1 FROM meta WHERE key=$1", [key])).rows[0]) return;
  const u = await pool.query("SELECT id FROM users WHERE lower(username)='denise.guerrera@positivegroup.com' AND active");
  if (!u.rows[0]) { console.log("fix tutte a Denise: utente non trovato, salto"); return; }
  const uid = "u" + u.rows[0].id;
  const client = await pool.connect(); let n = 0;
  try {
    await client.query("BEGIN");
    const aids = (await client.query("SELECT DISTINCT it->>'aid' AS aid FROM docs d, jsonb_array_elements(d.data->'items') it WHERE d.col='contatti' AND NOT d.deleted AND it->>'aid' IS NOT NULL")).rows.map(r => r.aid);
    const cur = new Map((await client.query("SELECT id,data FROM docs WHERE col='assegna' AND NOT deleted")).rows.map(r => [r.id, r.data]));
    const now = new Date().toISOString();
    for (const aid of aids) {
      if (!/^[A-Za-z0-9_-]{1,40}$/.test(aid)) continue;
      const prev = cur.get(aid);
      if (prev && prev.uid === uid) continue;
      await putDoc("assegna", aid, Object.assign({}, prev || {}, { uid, at: now, by: "fix" }), client); n++;
    }
    await client.query("INSERT INTO meta(key,value) VALUES($1,$2)", [key, JSON.stringify({ n, tot: aids.length, at: now })]);
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  console.log("fix tutte a Denise: " + n + " aziende riassegnate");
}

// 2026-12-04: reset delle attività confermato dal titolare. Cancella chiamate, esiti, note, clic sul numero,
// task e piani del giorno; tutte le aziende tornano "da lavorare". Restano utenti, aziende (col fisso aziendale),
// contatti, campagne, obiettivi, demo da Attio e assegnazioni. Su Attio non cambia nulla.
async function resetAttivita() {
  const key = "fix_reset_attivita_20261204";
  if ((await pool.query("SELECT 1 FROM meta WHERE key=$1", [key])).rows[0]) return;
  const client = await pool.connect(); const n = {};
  try {
    await client.query("BEGIN");
    const del = async (col) => (await client.query("UPDATE docs SET deleted=true, data='{}'::jsonb, seq=nextval('docs_seq'), updated_at=now() WHERE col=$1 AND NOT deleted", [col])).rowCount;
    n.stato = await del("stato");
    n.task = await del("task");
    n.oggi = await del("oggi");
    const az = (await client.query("SELECT id,data FROM docs WHERE col='aziende' AND NOT deleted")).rows;
    n.aziende = 0; n.fissi = 0;
    for (const r of az) {
      const f = r.data && r.data.fisso;
      if (f) { await putDoc("aziende", r.id, { aid: r.id, bucket: r.data.bucket, storico: [], esito: "", chiamate: 0, ultimo: "", by: null, fisso: f }, client); n.fissi++; }
      else await client.query("UPDATE docs SET deleted=true, data='{}'::jsonb, seq=nextval('docs_seq'), updated_at=now() WHERE col='aziende' AND id=$1", [r.id]);
      n.aziende++;
    }
    n.coda = (await client.query("UPDATE attio_queue SET status='skipped', last_error='reset attività 2026-12-04' WHERE status IN ('pending','failed')")).rowCount;
    await client.query("INSERT INTO meta(key,value) VALUES($1,$2)", [key, JSON.stringify(Object.assign({ at: new Date().toISOString() }, n))]);
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  console.log("reset attività fatto: " + JSON.stringify(n));
}

// Reset richiesto il 2026-12-04: via i dati importati (contatti, aziende, assegnazioni, attività).
// Restano utenti, campagne/obiettivi e solo quello che arriva dalla sync Attio (demo e task di Attio).
// Prima copia tutto in docs_backup_20261204 / attio_links_backup_20261204.
async function resetImportati(key = "fix_reset_importati_20261204", bk = "20261204") {
  if ((await pool.query("SELECT 1 FROM meta WHERE key=$1", [key])).rows[0]) return;
  const client = await pool.connect(); const n = {};
  const keepTask = "(id LIKE 'attio\\_%' OR id LIKE 'noshow\\_%' OR id LIKE 'dsdr\\_%' OR COALESCE(data->>'origine','') IN ('attio','demo'))";
  try {
    await client.query("BEGIN");
    await client.query("CREATE TABLE IF NOT EXISTS docs_backup_" + bk + " AS SELECT * FROM docs WHERE false");
    await client.query("CREATE TABLE IF NOT EXISTS attio_links_backup_" + bk + " AS SELECT * FROM attio_links WHERE false");
    n.backup = (await client.query("INSERT INTO docs_backup_" + bk + " SELECT * FROM docs WHERE NOT deleted")).rowCount;
    await client.query("INSERT INTO attio_links_backup_" + bk + " SELECT * FROM attio_links");
    const del = async (where) => (await client.query("UPDATE docs SET deleted=true, data='{}'::jsonb, seq=nextval('docs_seq'), updated_at=now() WHERE NOT deleted AND " + where)).rowCount;
    for (const col of ["contatti", "aziende", "assegna", "stato", "oggi", "tel"]) n[col] = await del("col='" + col + "'");
    n.task = await del("col='task' AND NOT " + keepTask);
    // demo e task rimasti non puntano più ad aziende/contatti locali
    for (const col of ["demo", "task"]) {
      const { rows } = await client.query("SELECT id,data FROM docs WHERE col=$1 AND NOT deleted", [col]);
      for (const r of rows) if (r.data.aid || r.data.cid) await putDoc(col, r.id, Object.assign({}, r.data, { aid: null, cid: null }), client);
      n[col + "_rimasti"] = rows.length;
    }
    n.links = (await client.query("DELETE FROM attio_links WHERE kind IN ('company','person')")).rowCount;
    n.coda = (await client.query("UPDATE attio_queue SET status='skipped', last_error='reset importati ' || $1 WHERE status IN ('pending','failed')", [bk])).rowCount;
    await client.query("INSERT INTO meta(key,value) VALUES($1,$2)", [key, JSON.stringify(Object.assign({ at: new Date().toISOString() }, n))]);
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  console.log("reset importati fatto: " + JSON.stringify(n));
}

// I task "Richiamare" della lista di Denise (import del 4/12) erano finiti a chi ha importato: passano a Denise
async function fixTaskDenise(key = "fix_task_import_denise_20261204") {
  if ((await pool.query("SELECT 1 FROM meta WHERE key=$1", [key])).rows[0]) return;
  const { rows: us } = await pool.query("SELECT id FROM users WHERE active AND name ILIKE 'Denise%'");
  if (us.length !== 1) { console.log("fix task Denise: utente non univoco, salto"); return; }
  const den = "u" + us[0].id; let n = 0;
  const { rows } = await pool.query("SELECT id,data FROM docs WHERE col='task' AND NOT deleted AND (id LIKE 'impric\\_%' OR id LIKE 'impaz\\_%') AND COALESCE(data->>'fatto','false')<>'true' AND data->>'by'=data->>'assegnatoDa'");
  for (const t of rows) if (t.data.by !== den) { await putDoc("task", t.id, Object.assign({}, t.data, { by: den }), null); n++; }
  await pool.query("INSERT INTO meta(key,value) VALUES($1,$2)", [key, JSON.stringify({ at: new Date().toISOString(), n, to: den })]);
  console.log("fix task Denise: " + n + " task spostati a " + den);
}

// Task del file importato superati: se dopo l'import il contatto ha avuto un nuovo esito di chiamata, il richiamo del file si chiude
// Richiami superati (9/12): l'esito dato dai tasti rapidi non chiudeva i richiami aperti del contatto.
// Per ogni contatto: i richiami aperti creati prima dell'ultimo esito di chiamata si chiudono; di quelli creati dopo resta solo il più recente.
async function fixRicSuperati(key = "fix_ric_superati_20261209") {
  if ((await pool.query("SELECT 1 FROM meta WHERE key=$1", [key])).rows[0]) return;
  const { rows } = await pool.query("SELECT id,data FROM docs WHERE col='task' AND NOT deleted AND COALESCE(data->>'fatto','false')<>'true' AND COALESCE(data->>'cid','')<>'' AND (data->>'tipo'='richiama' OR id LIKE 'impric\\_%' OR id LIKE 'impaz\\_%')");
  const byCid = new Map(); for (const t of rows) { const k = t.data.cid + "|" + (t.data.by || ""); if (!byCid.has(k)) byCid.set(k, []); byCid.get(k).push(t); }
  const now = new Date().toISOString(), chiusi = [];
  for (const [k, ts] of byCid) {
    const [cid, by] = k.split("|");
    const { rows: st } = await pool.query("SELECT data FROM docs WHERE col='stato' AND NOT deleted AND (id=$1 OR id LIKE $2)", [cid, cid + "@%"]);
    let last = ""; for (const r of st) for (const e of (r.data.storico || [])) if (e.tipo === "chiamata" && e.esito && !e.imp && (!by || e.by === by) && e.at > last) last = e.at;
    if (!last) continue;
    const dopo = ts.filter(t => (t.data.creato || "") > last).sort((a, b) => String(b.data.creato).localeCompare(String(a.data.creato)));
    const tieni = dopo[0] ? dopo[0].id : null;
    for (const t of ts) if (t.id !== tieni) { await putDoc("task", t.id, Object.assign({}, t.data, { fatto: true, fattoAt: now, fattoDa: by || null, chiusoAuto: "superato dall'esito del " + last }), null); chiusi.push(t.id); }
  }
  await pool.query("INSERT INTO meta(key,value) VALUES($1,$2)", [key, JSON.stringify({ at: now, n: chiusi.length, chiusi })]);
  console.log("richiami superati chiusi: " + chiusi.length);
}
async function fixImpSuperati(key = "fix_imp_superati_20261204") {
  if ((await pool.query("SELECT 1 FROM meta WHERE key=$1", [key])).rows[0]) return;
  const { rows } = await pool.query("SELECT id,data FROM docs WHERE col='task' AND NOT deleted AND (id LIKE 'impric\\_%' OR id LIKE 'impaz\\_%') AND COALESCE(data->>'fatto','false')<>'true' AND COALESCE(data->>'cid','')<>''");
  const now = new Date().toISOString(); const chiusi = [];
  for (const t of rows) {
    const { rows: st } = await pool.query("SELECT data FROM docs WHERE col='stato' AND id=$1 AND NOT deleted", [t.data.cid]);
    const ev = st[0] && (st[0].data.storico || []).find(e => e.tipo === "chiamata" && e.esito && !e.imp && e.at > (t.data.creato || ""));
    if (ev) { await putDoc("task", t.id, Object.assign({}, t.data, { fatto: true, fattoAt: now, fattoDa: ev.by || null, chiusoAuto: "nuovo esito " + ev.at }), null); chiusi.push(t.id); }
  }
  await pool.query("INSERT INTO meta(key,value) VALUES($1,$2)", [key, JSON.stringify({ at: now, chiusi })]);
  console.log("task import superati chiusi: " + chiusi.join(", "));
}

// Import del 4/12 (lista Denise): Denise era scelta nel menu BDR ma senza "Assegna le selezionate", quindi nessuna azienda assegnata.
// Se non c'è nessuna assegnazione, tutte le aziende presenti vanno a Denise.
async function fixAssegnaDenise(key = "fix_assegna_denise_20261204") {
  if ((await pool.query("SELECT 1 FROM meta WHERE key=$1", [key])).rows[0]) return;
  const { rows: us } = await pool.query("SELECT id FROM users WHERE active AND name ILIKE 'Denise%'");
  const { rows: ex } = await pool.query("SELECT count(*)::int n FROM docs WHERE col='assegna' AND NOT deleted");
  let n = 0;
  if (us.length === 1 && ex[0].n === 0) {
    const den = "u" + us[0].id;
    const { rows: bl } = await pool.query("SELECT data FROM docs WHERE col='contatti' AND NOT deleted");
    const aids = [...new Set(bl.flatMap(b => (b.data.items || []).map(x => x.aid)).filter(Boolean))];
    const client = await pool.connect();
    try { await client.query("BEGIN"); await assignMany(aids, den, "sistema", client); await client.query("COMMIT"); n = aids.length; }
    catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  }
  await pool.query("INSERT INTO meta(key,value) VALUES($1,$2)", [key, JSON.stringify({ at: new Date().toISOString(), n })]);
  console.log("fix assegna Denise: " + n + " aziende");
}

// Multi-campagna (2026-12-04): assegnazioni, esiti e storico passano a documenti per campagna (id "<aid>@<campagna>",
// "<cid>@<campagna>"). La scheda azienda condivisa "<aid>" tiene solo il fisso. Backup completo prima di toccare i dati.
async function fixMultiCampagna(key = "fix_multi_campagna_20261204") {
  if ((await pool.query("SELECT 1 FROM meta WHERE key=$1", [key])).rows[0]) return;
  const client = await pool.connect(); const n = { assegna: 0, stato: 0, aziende: 0, task: 0 };
  try {
    await client.query("BEGIN");
    await client.query("CREATE TABLE IF NOT EXISTS docs_backup_mc_20261204 AS SELECT * FROM docs WHERE col IN ('assegna','stato','aziende','task','oggi')");
    const del = (col, id) => client.query("UPDATE docs SET deleted=true, data='{}'::jsonb, seq=nextval('docs_seq'), updated_at=now() WHERE col=$1 AND id=$2", [col, id]);
    const exists = async (col, id) => !!(await client.query("SELECT 1 FROM docs WHERE col=$1 AND id=$2 AND NOT deleted", [col, id])).rows[0];
    const { rows: bl } = await client.query("SELECT data FROM docs WHERE col='contatti' AND NOT deleted");
    const aidOfCid = new Map(); bl.forEach(b => (b.data.items || []).forEach(c => aidOfCid.set(c.id, c.aid)));
    const campByAid = new Map(), nameByCamp = new Map([["generale", "Generale"]]);
    for (const r of (await client.query("SELECT id,data FROM docs WHERE col='assegna' AND NOT deleted AND id NOT LIKE '%@%'")).rows) {
      const campagna = String(r.data.campagna || "Generale").slice(0, 60), camp = slugC(campagna);
      campByAid.set(r.id, camp); nameByCamp.set(camp, campagna);
      if (!(await exists("assegna", r.id + "@" + camp))) await putDoc("assegna", r.id + "@" + camp, Object.assign({}, r.data, { aid: r.id, camp, campagna }), client);
      await del("assegna", r.id); n.assegna++;
    }
    for (const r of (await client.query("SELECT id,data FROM docs WHERE col='stato' AND NOT deleted AND id NOT LIKE '%@%'")).rows) {
      const aid = r.data.aid || aidOfCid.get(r.id); const camp = campByAid.get(aid) || "generale";
      if (!(await exists("stato", r.id + "@" + camp))) await putDoc("stato", r.id + "@" + camp, Object.assign({}, r.data, { cid: r.id, aid, camp, campagna: nameByCamp.get(camp) }), client);
      await del("stato", r.id); n.stato++;
    }
    for (const r of (await client.query("SELECT id,data FROM docs WHERE col='aziende' AND NOT deleted AND id NOT LIKE '%@%'")).rows) {
      const d = r.data || {}; const camp = campByAid.get(r.id) || "generale";
      const lavorata = (d.storico || []).length || d.esito || d.chiamate || d.ultimo;
      if (lavorata && !(await exists("aziende", r.id + "@" + camp))) { const w = Object.assign({}, d, { aid: r.id, camp, campagna: nameByCamp.get(camp) }); delete w.fisso; await putDoc("aziende", r.id + "@" + camp, w, client); n.aziende++; }
      if (d.fisso) await putDoc("aziende", r.id, { aid: r.id, bucket: d.bucket, fisso: d.fisso }, client); else await del("aziende", r.id);
    }
    // task aperti senza campagna: prendono quella dell'azienda
    for (const r of (await client.query("SELECT id,data FROM docs WHERE col='task' AND NOT deleted AND COALESCE(data->>'fatto','false')<>'true' AND COALESCE(data->>'campagna','')='' AND COALESCE(data->>'aid','')<>''")).rows) {
      const camp = campByAid.get(r.data.aid); if (!camp || camp === "generale") continue;
      await putDoc("task", r.id, Object.assign({}, r.data, { campagna: nameByCamp.get(camp) }), client); n.task++;
    }
    await client.query("INSERT INTO meta(key,value) VALUES($1,$2)", [key, JSON.stringify(Object.assign({ at: new Date().toISOString() }, n))]);
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  console.log("multi-campagna: " + JSON.stringify(n));
}

// Multi-BDR (2026-12-05, richiesta utente): più BDR anche sulla stessa campagna. Le viste passano da <id>@<campagna> a
// <id>@<campagna>:<uid>, con il BDR assegnato oggi a quella campagna (o, se non c'è, chi ha lavorato la scheda). Backup prima.
async function fixMultiSdr(key = "fix_multi_sdr_20261205") {
  if ((await pool.query("SELECT 1 FROM meta WHERE key=$1", [key])).rows[0]) return;
  const client = await pool.connect(); const n = { assegna: 0, stato: 0, aziende: 0, senzaSdr: 0 };
  try {
    await client.query("BEGIN");
    await client.query("CREATE TABLE IF NOT EXISTS docs_backup_msdr_20261205 AS SELECT * FROM docs WHERE col IN ('assegna','stato','aziende')");
    const del = (col, id) => client.query("UPDATE docs SET deleted=true, data='{}'::jsonb, seq=nextval('docs_seq'), updated_at=now() WHERE col=$1 AND id=$2", [col, id]);
    const uidOf = new Map();
    for (const r of (await client.query("SELECT id,data FROM docs WHERE col='assegna' AND NOT deleted AND id LIKE '%@%' AND id NOT LIKE '%:%'")).rows) {
      const uid = r.data.uid; if (!uid) { await del("assegna", r.id); continue; }
      uidOf.set(r.id, uid);
      await putDoc("assegna", r.id + ":" + uid, Object.assign({}, r.data, { camp: r.id.split("@")[1] + ":" + uid }), client); await del("assegna", r.id); n.assegna++;
    }
    for (const col of ["stato", "aziende"]) {
      for (const r of (await client.query("SELECT id,data FROM docs WHERE col=$1 AND NOT deleted AND id LIKE '%@%' AND id NOT LIKE '%:%'", [col])).rows) {
        const [base, camp] = r.id.split("@"); const aid = col === "aziende" ? base : r.data.aid;
        const uid = uidOf.get(aid + "@" + camp) || r.data.by || ([...(r.data.storico || [])].reverse().find(e => e.by && e.by !== "fix") || {}).by;
        if (!uid || !/^u\d+$/.test(uid)) { n.senzaSdr++; continue; }
        await putDoc(col, r.id + ":" + uid, Object.assign({}, r.data, { camp: camp + ":" + uid }), client); await del(col, r.id); n[col]++;
      }
    }
    await client.query("INSERT INTO meta(key,value) VALUES($1,$2)", [key, JSON.stringify(Object.assign({ at: new Date().toISOString() }, n))]);
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
  console.log("multi-sdr: " + JSON.stringify(n));
}

// una tantum: ripara gli accenti rovinati già salvati (contatti, aziende, task, demo, assegnazioni, stato)
async function fixAccenti(key = "fix_accenti_20261204") {
  if ((await pool.query("SELECT 1 FROM meta WHERE key=$1", [key])).rows[0]) return;
  const { rows } = await pool.query("SELECT col,id,data FROM docs WHERE NOT deleted AND col IN ('contatti','aziende','task','demo','assegna','stato','oggi') AND data::text ~ '[√¬ƒ≈‚]'");
  const esempi = []; let n = 0;
  for (const r of rows) {
    const next = fixMojibakeDeep(r.data);
    if (JSON.stringify(next) === JSON.stringify(r.data)) continue;
    if (r.col === "contatti") (r.data.items || []).forEach((c, i) => { if (c.az !== next.items[i].az && esempi.length < 20) esempi.push(c.az + " → " + next.items[i].az); });
    await putDoc(r.col, r.id, next, null); n++;
  }
  await pool.query("INSERT INTO meta(key,value) VALUES($1,$2)", [key, JSON.stringify({ at: new Date().toISOString(), docs: n, esempi: [...new Set(esempi)] })]);
  console.log("accenti riparati in " + n + " documenti");
}

// Schede azienda salvate senza bucket (fisso dall'import, "No target" dal file): invisibili nelle pagine
async function fixBucket(key = "fix_bucket_aziende_20261204") {
  if ((await pool.query("SELECT 1 FROM meta WHERE key=$1", [key])).rows[0]) return;
  const { rows } = await pool.query("SELECT col,id,data FROM docs WHERE col IN ('aziende','stato') AND NOT deleted AND data->'bucket' IS NULL");
  for (const r of rows) await putDoc(r.col, r.id, r.data, null);
  await pool.query("INSERT INTO meta(key,value) VALUES($1,$2)", [key, JSON.stringify({ at: new Date().toISOString(), n: rows.length })]);
  console.log("fix bucket: " + rows.length + " schede");
}

migrate().then(() => oneTimeFixes()).then(() => fixBucket()).then(() => fixMultiCampagna()).then(() => fixAccenti()).then(() => fixMultiSdr()).then(async () => { // backup prima del reimport delle liste Filippo/Denise (2026-12-05)
  if ((await pool.query("SELECT 1 FROM meta WHERE key='backup_pre_reimport_20261205'")).rows[0]) return;
  await pool.query("CREATE TABLE IF NOT EXISTS docs_backup_20261205 AS SELECT * FROM docs");
  await pool.query("INSERT INTO meta(key,value) VALUES('backup_pre_reimport_20261205',$1)", [JSON.stringify({ at: new Date().toISOString() })]);
  console.log("backup docs_backup_20261205 fatto"); }).then(() => fixTaskDenise()).then(() => fixImpSuperati()).then(() => fixRiassegnate()).then(() => fixAssegnaDenise()).then(() => resetAttivita()).then(() => resetImportati()).then(() => resetImportati("fix_reset_importati_20261204b", "20261204b")).then(() => resetImportati("fix_reset_importati_20261204c", "20261204c")).then(() => resetImportati("fix_reset_importati_20261209", "20261209")).then(() => fixRicSuperati()).then(() => seedScript()).then(() => phoneApi.init()).then(() => calllogApi.init()).then(() => pauseApi.init()).then(() => {
  attio.init(pool, { getDoc });
  app.listen(PORT, () => console.log("Ponte in ascolto sulla porta " + PORT));
}).catch(e => { console.error("Avvio non riuscito", e); process.exit(1); });
