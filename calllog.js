// App Android "Ponte Chiamate": legge il registro chiamate del telefono del BDR e manda a Ponte
// durata e risposta delle chiamate fatte ai numeri dei contatti (o al fisso delle aziende).
// Tutte le chiamate lette dal telefono restano anche in calllog_raw (backup: non si cancellano mai,
// così se il BDR svuota la cronologia sul telefono non si perde nulla). In calllog vanno quelle ai numeri di Ponte.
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
      ALTER TABLE calllog_devices ADD COLUMN IF NOT EXISTS ver TEXT;
      ALTER TABLE calllog_devices ADD COLUMN IF NOT EXISTS android TEXT;
      ALTER TABLE calllog_devices ADD COLUMN IF NOT EXISTS perm BOOLEAN;
      ALTER TABLE calllog_devices ADD COLUMN IF NOT EXISTS last_read INT;
      ALTER TABLE calllog_devices ADD COLUMN IF NOT EXISTS last_matched INT;
      ALTER TABLE calllog_devices ADD COLUMN IF NOT EXISTS noperm_at TIMESTAMPTZ;
      CREATE TABLE IF NOT EXISTS calllog_app (user_id INT PRIMARY KEY, ver TEXT, ua TEXT, first_seen TIMESTAMPTZ NOT NULL DEFAULT now(), seen_at TIMESTAMPTZ NOT NULL DEFAULT now());
      CREATE TABLE IF NOT EXISTS calllog_raw (
        user_id INT NOT NULL,
        ts BIGINT NOT NULL,
        num TEXT NOT NULL,
        raw TEXT,
        dur INT NOT NULL,
        tipo INT NOT NULL,
        device_id INT,
        at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, ts, num)
      );
    `);
    // le chiamate già salvate entrano anche nel backup (una volta sola)
    await pool.query("INSERT INTO calllog_raw(user_id,ts,num,dur,tipo,at) SELECT user_id,ts,num,dur,tipo,at FROM calllog ON CONFLICT DO NOTHING");
    setTimeout(() => rematch().catch(e => console.error("rematch", e.message)), 60000);
    setInterval(() => rematch().catch(e => console.error("rematch", e.message)), 30 * 60000);
  }
  // chiave del backup: numKey, o le cifre per i numeri corti/nascosti
  const rawKey = n => numKey(n) || ("x" + String(n || "").replace(/\D/g, "").slice(0, 20));

  // salva in calllog le chiamate ai numeri di Ponte e aggiorna la scheda telefono di contatto/azienda
  async function storeMatched(userId, list, idx) {
    const uid = "u" + userId; const touched = new Map(); let matched = 0;
    for (const x of list) {
      const hit = x.num && idx.get(x.num); if (!hit) continue;
      const r = await pool.query("INSERT INTO calllog(user_id,ts,num,dur,tipo,cid,aid) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING", [userId, x.ts, x.num, x.dur, x.tipo, hit.cid, hit.aid]);
      if (!r.rowCount) continue;
      matched++;
      const docId = hit.cid || ("az_" + hit.aid);
      if (!touched.has(docId)) touched.set(docId, { cid: hit.cid, aid: hit.aid, add: [] });
      touched.get(docId).add.push({ at: new Date(x.ts).toISOString(), d: x.dur, ty: x.tipo, by: uid });
    }
    for (const [id, t] of touched) {
      const { rows } = await pool.query("SELECT data FROM docs WHERE col='tel' AND id=$1 AND NOT deleted", [id]);
      const prev = rows[0] ? rows[0].data : {};
      const list2 = (prev.calls || []).concat(t.add).sort((a, b) => a.at.localeCompare(b.at)).slice(-100);
      await putDoc("tel", id, { cid: t.cid, aid: t.aid, calls: list2 }, null);
    }
    return matched;
  }

  // ogni 30 minuti: chiamate del backup (ultimi 120 giorni) a numeri entrati in Ponte dopo (es. contatti importati dopo la chiamata)
  let rematching = false;
  async function rematch() {
    if (rematching) return 0; rematching = true;
    try {
      const { rows } = await pool.query(`SELECT r.user_id, r.ts::bigint ts, r.num, r.dur, r.tipo FROM calllog_raw r
        WHERE r.ts > (extract(epoch from now())*1000 - 120::bigint*86400000) AND r.num NOT LIKE 'x%' AND r.tipo IN (1,2,3,5)
        AND NOT EXISTS (SELECT 1 FROM calllog c WHERE c.user_id=r.user_id AND c.ts=r.ts AND c.num=r.num) ORDER BY r.ts`);
      if (!rows.length) return 0;
      const idx = await numberIndex(); const by = new Map();
      for (const r of rows) { if (!idx.has(r.num)) continue; if (!by.has(r.user_id)) by.set(r.user_id, []); by.get(r.user_id).push({ ts: Number(r.ts), num: r.num, dur: r.dur, tipo: r.tipo }); }
      let n = 0; for (const [u, l] of by) n += await storeMatched(u, l, idx);
      if (n) console.log("calllog rematch: " + n + " chiamate collegate a contatti di Ponte");
      return n;
    } finally { rematching = false; }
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
    const b = req.body || {};
    await pool.query("INSERT INTO calllog_devices(user_id,token_hash,label,ver,android) VALUES($1,$2,$3,$4,$5)", [req.user.id, sha(token), String(b.label || "Telefono").slice(0, 80), b.ver ? String(b.ver).slice(0, 20) : null, b.android ? String(b.android).slice(0, 40) : null]);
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

  // l'app dice che non può leggere il registro chiamate (permesso mancante o bloccato da Android)
  app.post("/api/calllog/stato", wrap(async (req, res) => {
    const dev = await deviceUser(req);
    if (!dev) return res.status(401).json({ error: "Telefono non abbinato: rifai l'accesso nell'app" });
    const b = req.body || {};
    await pool.query("UPDATE calllog_devices SET perm=$2, noperm_at=CASE WHEN $2 THEN NULL ELSE now() END, ver=COALESCE($3,ver), android=COALESCE($4,android) WHERE id=$1",
      [dev.id, b.perm === true, b.ver ? String(b.ver).slice(0, 20) : null, b.android ? String(b.android).slice(0, 40) : null]);
    res.json({ ok: true });
  }));

  // l'app manda le ultime chiamate: [{n:numero, t:ms, d:secondi, ty:tipo CallLog}]
  app.post("/api/calllog/upload", wrap(async (req, res) => {
    const dev = await deviceUser(req);
    if (!dev) return res.status(401).json({ error: "Telefono non abbinato: rifai l'accesso nell'app" });
    const calls = Array.isArray((req.body || {}).calls) ? req.body.calls.slice(0, 500) : [];
    const bb = req.body || {};
    await pool.query("UPDATE calllog_devices SET last_seen=now(), last_read=$2, ver=COALESCE($3,ver), android=COALESCE($4,android), perm=true, noperm_at=NULL WHERE id=$1",
      [dev.id, calls.length, bb.ver ? String(bb.ver).slice(0, 20) : null, bb.android ? String(bb.android).slice(0, 40) : null]);
    // 1) backup di tutte le chiamate lette (anche numeri non in Ponte): non si sovrascrive e non si cancella
    const good = [], seenK = new Set();
    for (const x of calls) {
      const ts = Number(x.t), dur = Math.max(0, Math.min(36000, parseInt(x.d, 10) || 0)), ty = parseInt(x.ty, 10) || 0;
      if (!Number.isFinite(ts) || ts < 1.6e12 || ts > Date.now() + 864e5) continue;
      const nk = rawKey(x.n); if (seenK.has(ts + "|" + nk)) continue; seenK.add(ts + "|" + nk);
      good.push({ ts, num: nk, raw: String(x.n || "").replace(/[^\d+*#]/g, "").slice(0, 30) || null, dur, tipo: ty });
    }
    let saved = 0;
    if (good.length) {
      const r = await pool.query(`INSERT INTO calllog_raw(user_id,ts,num,raw,dur,tipo,device_id)
        SELECT $1, t.ts, t.num, t.raw, t.dur, t.tipo, $2 FROM unnest($3::bigint[],$4::text[],$5::text[],$6::int[],$7::int[]) AS t(ts,num,raw,dur,tipo)
        ON CONFLICT (user_id,ts,num) DO UPDATE SET raw=COALESCE(calllog_raw.raw,EXCLUDED.raw), device_id=COALESCE(calllog_raw.device_id,EXCLUDED.device_id)
        RETURNING (xmax = 0) AS nuovo`,
        [dev.user_id, dev.id, good.map(g => g.ts), good.map(g => g.num), good.map(g => g.raw), good.map(g => g.dur), good.map(g => g.tipo)]);
      saved = r.rows.filter(x => x.nuovo).length;
    }
    // 2) le chiamate ai numeri di Ponte vanno nel registro di lavoro
    const idx = await numberIndex();
    const matched = await storeMatched(dev.user_id, good.filter(g => [1, 2, 3, 5].includes(g.tipo)), idx);
    await pool.query("UPDATE calllog_devices SET last_matched=$2 WHERE id=$1", [dev.id, matched]);
    res.json({ ok: true, received: calls.length, saved, matched });
  }));

  // chiamate fatte dal telefono, per BDR e giorno (ora di Roma): uscenti, risposte, di almeno 2 secondi,
  // contando una volta sola ogni numero nello stesso giorno. Admin vede tutti, il BDR solo sé.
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
    // durata (secondi) delle chiamate uscenti con risposta: solo admin
    const durs = {};
    if (admin) {
      const { rows: dr } = await pool.query(`SELECT user_id, to_char(to_timestamp(ts/1000.0) AT TIME ZONE 'Europe/Rome','YYYY-MM-DD') AS day, SUM(dur)::int AS s FROM calllog WHERE tipo=2 AND dur>=2 AND to_char(to_timestamp(ts/1000.0) AT TIME ZONE 'Europe/Rome','YYYY-MM')=$1 GROUP BY 1,2`, [mese]);
      for (const r of dr) { const u = "u" + r.user_id; (durs[u] = durs[u] || {})[r.day] = r.s; }
    }
    res.json({ mese, devs: dv.map(r => "u" + r.user_id), days, durs });
  }));

  // challenge: solo conteggi (nessuna durata) delle chiamate fatte per persona nel periodo, visibili a tutti
  app.get("/api/challenge", wrap(async (req, res) => {
    if (!req.user) return res.status(401).json({ error: "Accesso richiesto" });
    const ok = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
    const from = ok(req.query.from) ? req.query.from : new Date().toISOString().slice(0, 10), to = ok(req.query.to) ? req.query.to : from;
    const D = "to_char(to_timestamp(ts/1000.0) AT TIME ZONE 'Europe/Rome','YYYY-MM-DD')";
    const { rows } = await pool.query(`SELECT user_id, SUM(n)::int AS n FROM (SELECT user_id, ${D} AS day, COUNT(DISTINCT num) AS n FROM calllog WHERE tipo=2 AND dur>=2 AND ${D} BETWEEN $1 AND $2 GROUP BY 1,2) x GROUP BY 1`, [from, to]);
    const { rows: dv } = await pool.query("SELECT user_id FROM calllog_devices UNION SELECT user_id FROM calllog");
    const calls = {}; for (const r of rows) calls["u" + r.user_id] = r.n;
    // andamento: chiamate fatte per giorno, solo se richiesto (pagina Podio)
    const perDay = {};
    if (req.query.giorni === "1") {
      const { rows: pd } = await pool.query(`SELECT user_id, ${D} AS day, COUNT(DISTINCT num)::int AS n FROM calllog WHERE tipo=2 AND dur>=2 AND ${D} BETWEEN $1 AND $2 GROUP BY 1,2`, [from, to]);
      for (const r of pd) (perDay["u" + r.user_id] = perDay["u" + r.user_id] || {})[r.day] = r.n;
    }
    res.json({ from, to, devs: dv.map(r => "u" + r.user_id), calls, perDay });
  }));

  // stato dell'app per la pagina Telefono di Ponte
  app.get("/api/calllog/devices", wrap(async (req, res) => {
    if (!req.user) return res.status(401).json({ error: "Accesso richiesto" });
    const { rows } = await pool.query("SELECT id,label,created_at,last_seen,ver,perm,noperm_at,last_read FROM calllog_devices WHERE user_id=$1 ORDER BY id DESC", [req.user.id]);
    res.json(rows);
  }));
  app.post("/api/calllog/devices/remove", wrap(async (req, res) => {
    if (!req.user) return res.status(401).json({ error: "Accesso richiesto" });
    await pool.query("DELETE FROM calllog_devices WHERE id=$1 AND user_id=$2", [parseInt((req.body || {}).id, 10) || 0, req.user.id]);
    res.json({ ok: true });
  }));

  // l'app Ponte apre il sito con lo user agent "PonteApp/1 (ver)": segniamo chi la usa e con che versione (al massimo ogni 5 minuti)
  const seen = new Map();
  function appSeen(req) {
    const ua = String(req.headers["user-agent"] || ""); if (!req.user || !ua.includes("PonteApp/")) return;
    const k = req.user.id, now = Date.now(); if (seen.get(k) > now - 300000) return; seen.set(k, now);
    const v = (ua.match(/PonteVer\/([\w.]+)/) || [])[1] || null;
    pool.query("INSERT INTO calllog_app(user_id,ver,ua) VALUES($1,$2,$3) ON CONFLICT (user_id) DO UPDATE SET ver=COALESCE(EXCLUDED.ver,calllog_app.ver), ua=EXCLUDED.ua, seen_at=now()", [k, v, ua.slice(0, 300)]).catch(() => {});
  }

  // Admin: stato dell'app di ogni utente e registro delle chiamate
  const isAdm = req => req.user && (req.user.role === "admin" || req.user.role === "superadmin");
  app.get("/api/admin/app-stato", wrap(async (req, res) => {
    if (!isAdm(req)) return res.status(403).json({ error: "Solo admin" });
    const { rows: us } = await pool.query("SELECT id,name,role,active FROM users WHERE active ORDER BY name");
    const { rows: dv } = await pool.query("SELECT id,user_id,label,created_at,last_seen,ver,android,perm,last_read,last_matched,noperm_at FROM calllog_devices ORDER BY id DESC");
    const { rows: ap } = await pool.query("SELECT user_id,ver,first_seen,seen_at FROM calllog_app");
    const { rows: cl } = await pool.query("SELECT user_id, COUNT(*)::int n7, MAX(ts)::bigint last_ts FROM calllog WHERE ts > (extract(epoch from now())*1000 - 7*86400000) GROUP BY 1");
    const { rows: rw } = await pool.query("SELECT user_id, COUNT(*)::int n, MIN(ts)::bigint min_ts, MAX(ts)::bigint max_ts FROM calllog_raw GROUP BY 1");
    const { rows: cr } = await pool.query("SELECT DISTINCT ON (user_id) user_id,at,tipo,ver FROM calllog_crash WHERE user_id IS NOT NULL ORDER BY user_id, at DESC");
    res.json(us.map(u => ({ uid: "u" + u.id, name: u.name, role: u.role,
      app: ap.find(a => a.user_id === u.id) || null,
      devices: dv.filter(d => d.user_id === u.id),
      calls7: (cl.find(c => c.user_id === u.id) || {}).n7 || 0,
      lastCall: Number((cl.find(c => c.user_id === u.id) || {}).last_ts) || null,
      backup: (b => b ? { n: b.n, from: Number(b.min_ts), to: Number(b.max_ts) } : null)(rw.find(b => b.user_id === u.id)),
      crash: cr.find(c => c.user_id === u.id) || null })));
  }));
  app.get("/api/admin/registro-chiamate", wrap(async (req, res) => {
    if (!isAdm(req)) return res.status(403).json({ error: "Solo admin" });
    const okD = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
    const from = okD(req.query.from) ? req.query.from : new Date().toISOString().slice(0, 10);
    const to = okD(req.query.to) ? req.query.to : from;
    const uid = parseInt(String(req.query.uid || "").replace(/^u/, ""), 10);
    const args = [from, to]; let w = "";
    if (Number.isFinite(uid)) { args.push(uid); w = " AND user_id=$3"; }
    const tutti = req.query.tutti === "1";
    const { rows } = await pool.query(tutti
      ? `SELECT r.user_id, r.ts::bigint ts, r.num, r.dur, r.tipo, c.cid, c.aid, (c.ts IS NOT NULL) inponte FROM calllog_raw r LEFT JOIN calllog c ON c.user_id=r.user_id AND c.ts=r.ts AND c.num=r.num
        WHERE to_char(to_timestamp(r.ts/1000.0) AT TIME ZONE 'Europe/Rome','YYYY-MM-DD') BETWEEN $1 AND $2${w.replace("user_id", "r.user_id")} ORDER BY r.ts DESC LIMIT 3000`
      : `SELECT user_id, ts::bigint ts, num, dur, tipo, cid, aid, true inponte FROM calllog
        WHERE to_char(to_timestamp(ts/1000.0) AT TIME ZONE 'Europe/Rome','YYYY-MM-DD') BETWEEN $1 AND $2${w} ORDER BY ts DESC LIMIT 3000`, args);
    res.json({ from, to, tutti, rows: rows.map(r => ({ uid: "u" + r.user_id, ts: Number(r.ts), num: r.num, dur: r.dur, tipo: r.tipo, cid: r.cid, aid: r.aid, inPonte: !!r.inponte })) });
  }));

  // Admin: scarica il backup completo delle chiamate (CSV, separatore ;) per periodo e utente
  app.get("/api/admin/backup-chiamate.csv", wrap(async (req, res) => {
    if (!isAdm(req)) return res.status(403).json({ error: "Solo admin" });
    const okD = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
    const from = okD(req.query.from) ? req.query.from : "2000-01-01", to = okD(req.query.to) ? req.query.to : "2999-12-31";
    const uid = parseInt(String(req.query.uid || "").replace(/^u/, ""), 10);
    const args = [from, to]; let w = "";
    if (Number.isFinite(uid)) { args.push(uid); w = " AND r.user_id=$3"; }
    const { rows } = await pool.query(`SELECT u.name, r.ts::bigint ts, r.num, r.raw, r.dur, r.tipo, c.cid, c.aid,
        to_char(to_timestamp(r.ts/1000.0) AT TIME ZONE 'Europe/Rome','YYYY-MM-DD HH24:MI:SS') quando
      FROM calllog_raw r LEFT JOIN users u ON u.id=r.user_id LEFT JOIN calllog c ON c.user_id=r.user_id AND c.ts=r.ts AND c.num=r.num
      WHERE to_char(to_timestamp(r.ts/1000.0) AT TIME ZONE 'Europe/Rome','YYYY-MM-DD') BETWEEN $1 AND $2${w} ORDER BY r.ts`, args);
    const tipo = t => ({ 1: "In arrivo", 2: "Uscente", 3: "Persa", 4: "Segreteria", 5: "Rifiutata", 6: "Bloccata" })[t] || ("Tipo " + t);
    const q = v => { v = v == null ? "" : String(v); return /[;"\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
    const out = ["Data e ora;Utente;Tipo;Durata (s);Numero;Contatto Ponte;Azienda Ponte"].concat(rows.map(r =>
      [r.quando, r.name || "", tipo(r.tipo), r.dur, r.raw || r.num, r.cid || "", r.aid || ""].map(q).join(";")));
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="backup-chiamate-' + (from === "2000-01-01" ? "tutto" : from + "_" + to) + '.csv"');
    res.send("\ufeff" + out.join("\r\n"));
  }));

  return { init, numKey, appSeen, rematch };
};
