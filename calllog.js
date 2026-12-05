// App Android "Ponte Chiamate": legge il registro chiamate del telefono dell'SDR e manda a Ponte
// durata e risposta delle chiamate fatte ai numeri dei contatti (o al fisso delle aziende).
// Le chiamate a numeri che non sono in Ponte vengono scartate subito: non si salvano.
const crypto = require("crypto");
const bcrypt = require("bcryptjs");

const sha = t => crypto.createHash("sha256").update(String(t)).digest("hex");
// chiave del numero: solo cifre, senza prefisso internazionale, ultime 9 cifre
function numKey(v) {
  let d = String(v || "").replace(/\D/g, "");
  if (d.startsWith("0039")) d = d.slice(4); else if (d.startsWith("39") && d.length > 10) d = d.slice(2);
  return d.length >= 6 ? d.slice(-9) : "";
}

module.exports = function calllog({ app, pool, wrap, putDoc, tooMany, fail }) {
  async function init() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS calllog_devices (
        id SERIAL PRIMARY KEY,
        user_id INT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        label TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_seen TIMESTAMPTZ
      );
      CREATE TABLE IF NOT EXISTS calllog_crash (
        id SERIAL PRIMARY KEY,
        at TIMESTAMPTZ NOT NULL DEFAULT now(),
        user_id INT,
        tipo TEXT, ver TEXT, model TEXT, android TEXT, stack TEXT
      );
      CREATE TABLE IF NOT EXISTS calllog (
        user_id INT NOT NULL,
        ts BIGINT NOT NULL,
        num TEXT NOT NULL,
        dur INT NOT NULL,
        tipo INT NOT NULL,
        cid TEXT,
        aid TEXT,
        at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, ts, num)
      );
    `);
  }

  // abbinamento dall'app: email e password di Ponte -> token del telefono
  app.post("/api/calllog/pair", wrap(async (req, res) => {
    const ip = req.ip;
    if (tooMany(ip)) return res.status(429).json({ error: "Troppi tentativi. Riprova tra 15 minuti." });
    const username = String((req.body || {}).username || "").trim().toLowerCase();
    const password = String((req.body || {}).password || "");
    const { rows } = await pool.query("SELECT id,name,password_hash FROM users WHERE username=$1 AND active", [username]);
    const u = rows[0];
    if (!u || !u.password_hash || !(await bcrypt.compare(password, u.password_hash))) { fail(ip); return res.status(401).json({ error: "Email o password errate" }); }
    const token = crypto.randomBytes(32).toString("hex");
    await pool.query("INSERT INTO calllog_devices(user_id,token_hash,label) VALUES($1,$2,$3)", [u.id, sha(token), String((req.body || {}).label || "Telefono").slice(0, 80)]);
    res.json({ ok: true, token, name: u.name });
  }));

  // abbinamento dall'app Ponte: il telefono è già entrato in Ponte (cookie di sessione), niente seconda password
  app.post("/api/calllog/pair-session", wrap(async (req, res) => {
    if (!req.user) return res.status(401).json({ error: "Entra in Ponte" });
    const token = crypto.randomBytes(32).toString("hex");
    await pool.query("INSERT INTO calllog_devices(user_id,token_hash,label) VALUES($1,$2,$3)", [req.user.id, sha(token), String((req.body || {}).label || "Telefono").slice(0, 80)]);
    res.json({ ok: true, token, name: req.user.name });
  }));

  // l'app manda qui gli errori (chiusure improvvise o errori gestiti), per poterli correggere
  app.post("/api/calllog/crash", wrap(async (req, res) => {
    const ip = req.ip; if (tooMany(ip)) return res.status(429).json({ error: "Troppi invii" });
    const b = req.body || {}; const s = (v, n) => String(v || "").slice(0, n);
    const dev = await deviceUser(req).catch(() => null);
    const { rows } = await pool.query("SELECT count(*)::int n FROM calllog_crash WHERE at > now() - interval '1 hour'");
    if (rows[0].n < 200) await pool.query("INSERT INTO calllog_crash(user_id,tipo,ver,model,android,stack) VALUES($1,$2,$3,$4,$5,$6)", [dev ? dev.user_id : null, s(b.tipo, 40), s(b.ver, 20), s(b.model, 80), s(b.android, 40), s(b.stack, 6000)]);
    res.json({ ok: true });
  }));

  async function deviceUser(req) {
    const m = String(req.headers.authorization || "").match(/^Bearer ([a-f0-9]{64})$/);
    if (!m) return null;
    const { rows } = await pool.query("SELECT d.id,d.user_id FROM calllog_devices d JOIN users u ON u.id=d.user_id AND u.active WHERE d.token_hash=$1", [sha(m[1])]);
    return rows[0] || null;
  }

  // indice numero -> contatto / azienda (fisso)
  async function numberIndex() {
    const idx = new Map();
    const { rows: bl } = await pool.query("SELECT data FROM docs WHERE col='contatti' AND NOT deleted");
    for (const b of bl) for (const c of (b.data.items || [])) { const k = numKey(c.tel); if (k && !idx.has(k)) idx.set(k, { cid: c.id, aid: c.aid }); }
    const { rows: az } = await pool.query("SELECT id,data->>'fisso' AS f FROM docs WHERE col='aziende' AND NOT deleted AND COALESCE(data->>'fisso','')<>''");
    for (const a of az) { const k = numKey(a.f); if (k && !idx.has(k)) idx.set(k, { cid: null, aid: String(a.id).split("@")[0] }); }
    return idx;
  }

  // l'app manda le ultime chiamate: [{n:numero, t:ms, d:secondi, ty:tipo CallLog}]
  app.post("/api/calllog/upload", wrap(async (req, res) => {
    const dev = await deviceUser(req);
    if (!dev) return res.status(401).json({ error: "Telefono non abbinato: rifai l'accesso nell'app" });
    const calls = Array.isArray((req.body || {}).calls) ? req.body.calls.slice(0, 500) : [];
    await pool.query("UPDATE calllog_devices SET last_seen=now() WHERE id=$1", [dev.id]);
    const idx = await numberIndex(); const uid = "u" + dev.user_id;
    const touched = new Map(); let matched = 0;
    for (const x of calls) {
      const ts = Number(x.t), dur = Math.max(0, Math.min(36000, parseInt(x.d, 10) || 0)), ty = parseInt(x.ty, 10) || 0;
      if (!Number.isFinite(ts) || ts < 1.6e12 || ts > Date.now() + 864e5 || ![1, 2, 3, 5].includes(ty)) continue;
      const k = numKey(x.n); const hit = k && idx.get(k); if (!hit) continue; // numero non in Ponte: scartato
      const r = await pool.query("INSERT INTO calllog(user_id,ts,num,dur,tipo,cid,aid) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING", [dev.user_id, ts, k, dur, ty, hit.cid, hit.aid]);
      if (!r.rowCount) continue;
      matched++;
      const docId = hit.cid || ("az_" + hit.aid);
      if (!touched.has(docId)) touched.set(docId, { cid: hit.cid, aid: hit.aid, add: [] });
      touched.get(docId).add.push({ at: new Date(ts).toISOString(), d: dur, ty, by: uid });
    }
    for (const [id, t] of touched) {
      const { rows } = await pool.query("SELECT data FROM docs WHERE col='tel' AND id=$1 AND NOT deleted", [id]);
      const prev = rows[0] ? rows[0].data : {};
      const list = (prev.calls || []).concat(t.add).sort((a, b) => a.at.localeCompare(b.at)).slice(-100);
      await putDoc("tel", id, { cid: t.cid, aid: t.aid, calls: list }, null);
    }
    res.json({ ok: true, received: calls.length, matched });
  }));

  // chiamate fatte dal telefono, per SDR e giorno (ora di Roma): uscenti, risposte, di almeno 2 secondi,
  // contando una volta sola ogni numero nello stesso giorno. Admin vede tutti, l'SDR solo sé.
  app.get("/api/calllog/giorni", wrap(async (req, res) => {
    if (!req.user) return res.status(401).json({ error: "Accesso richiesto" });
    const mese = /^\d{4}-\d{2}$/.test(String(req.query.mese || "")) ? String(req.query.mese) : new Date().toISOString().slice(0, 7);
    const admin = req.user.role === "admin" || req.user.role === "superadmin";
    const who = admin ? null : req.user.id;
    const { rows: dv } = await pool.query("SELECT user_id FROM calllog_devices" + (who ? " WHERE user_id=$1" : "") + " UNION SELECT user_id FROM calllog" + (who ? " WHERE user_id=$1" : ""), who ? [who] : []);
    const q = `SELECT user_id, to_char(to_timestamp(ts/1000.0) AT TIME ZONE 'Europe/Rome','YYYY-MM-DD') AS day, COUNT(DISTINCT num)::int AS n
      FROM calllog WHERE tipo=2 AND dur>=2 AND to_char(to_timestamp(ts/1000.0) AT TIME ZONE 'Europe/Rome','YYYY-MM')=$1` + (who ? " AND user_id=$2" : "") + " GROUP BY 1,2";
    const { rows } = await pool.query(q, who ? [mese, who] : [mese]);
    const days = {};
    for (const r of rows) { const u = "u" + r.user_id; (days[u] = days[u] || {})[r.day] = r.n; }
    res.json({ mese, devs: dv.map(r => "u" + r.user_id), days });
  }));

  // stato dell'app per la pagina Telefono di Ponte
  app.get("/api/calllog/devices", wrap(async (req, res) => {
    if (!req.user) return res.status(401).json({ error: "Accesso richiesto" });
    const { rows } = await pool.query("SELECT id,label,created_at,last_seen FROM calllog_devices WHERE user_id=$1 ORDER BY id DESC", [req.user.id]);
    res.json(rows);
  }));
  app.post("/api/calllog/devices/remove", wrap(async (req, res) => {
    if (!req.user) return res.status(401).json({ error: "Accesso richiesto" });
    await pool.query("DELETE FROM calllog_devices WHERE id=$1 AND user_id=$2", [parseInt((req.body || {}).id, 10) || 0, req.user.id]);
    res.json({ ok: true });
  }));

  return { init, numKey };
};
