// "Chiama dal telefono": dal computer il tasto 📞 manda il numero al telefono dello stesso utente
// con una notifica push (Web Push). Sul telefono la pagina /telefono mostra il numero con un tasto grande.
const webpush = require("web-push");

module.exports = function phone({ app, pool, wrap, needUser }) {
  let keys = null;
  async function init() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS push_subs (
        id SERIAL PRIMARY KEY,
        user_id INT NOT NULL,
        endpoint TEXT UNIQUE NOT NULL,
        sub JSONB NOT NULL,
        label TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_ok TIMESTAMPTZ
      );
      CREATE TABLE IF NOT EXISTS phone_calls (
        user_id INT PRIMARY KEY,
        id BIGINT NOT NULL,
        data JSONB NOT NULL,
        at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) keys = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
    else {
      const { rows } = await pool.query("SELECT value FROM meta WHERE key='vapid'");
      if (rows[0]) keys = JSON.parse(rows[0].value);
      else { keys = webpush.generateVAPIDKeys(); await pool.query("INSERT INTO meta(key,value) VALUES('vapid',$1) ON CONFLICT (key) DO NOTHING", [JSON.stringify(keys)]); const r2 = await pool.query("SELECT value FROM meta WHERE key='vapid'"); keys = JSON.parse(r2.rows[0].value); }
    }
    webpush.setVapidDetails(process.env.VAPID_SUBJECT || "mailto:crm-sdr@example.invalid", keys.publicKey, keys.privateKey);
  }

  const uid = req => req.user.id;
  async function devices(u) { const { rows } = await pool.query("SELECT id,label,created_at,last_ok FROM push_subs WHERE user_id=$1 ORDER BY created_at", [u]); return rows; }
  async function sendAll(u, payload) {
    const { rows } = await pool.query("SELECT id,sub FROM push_subs WHERE user_id=$1", [u]);
    let sent = 0;
    await Promise.all(rows.map(async r => {
      try { await webpush.sendNotification(r.sub, JSON.stringify(payload), { TTL: 120, urgency: "high" }); sent++; await pool.query("UPDATE push_subs SET last_ok=now() WHERE id=$1", [r.id]); }
      catch (e) { if (e.statusCode === 404 || e.statusCode === 410) await pool.query("DELETE FROM push_subs WHERE id=$1", [r.id]); else console.error("push", e.statusCode || "", e.body || e.message); }
    }));
    return { sent, devices: rows.length };
  }
  const cleanTel = t => String(t || "").replace(/[^\d+]/g, "").slice(0, 20);

  app.get("/api/phone/status", needUser, wrap(async (req, res) => res.json({ key: keys.publicKey, devices: await devices(uid(req)) })));
  app.post("/api/phone/subscribe", needUser, wrap(async (req, res) => {
    const sub = req.body && req.body.sub;
    if (!sub || typeof sub.endpoint !== "string" || !/^https:\/\//.test(sub.endpoint) || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return res.status(400).json({ error: "Abbonamento non valido" });
    const label = String((req.body.label || "Telefono")).slice(0, 80);
    await pool.query("INSERT INTO push_subs(user_id,endpoint,sub,label) VALUES($1,$2,$3,$4) ON CONFLICT (endpoint) DO UPDATE SET user_id=EXCLUDED.user_id,sub=EXCLUDED.sub,label=EXCLUDED.label",
      [uid(req), sub.endpoint, { endpoint: sub.endpoint, keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) } }, label]);
    res.json({ ok: true, devices: await devices(uid(req)) });
  }));
  app.post("/api/phone/unsubscribe", needUser, wrap(async (req, res) => {
    const b = req.body || {};
    if (b.id) await pool.query("DELETE FROM push_subs WHERE id=$1 AND user_id=$2", [parseInt(b.id, 10) || 0, uid(req)]);
    else if (b.endpoint) await pool.query("DELETE FROM push_subs WHERE endpoint=$1 AND user_id=$2", [String(b.endpoint), uid(req)]);
    res.json({ ok: true, devices: await devices(uid(req)) });
  }));
  app.post("/api/phone/call", needUser, wrap(async (req, res) => {
    const b = req.body || {}; const tel = cleanTel(b.tel);
    if (tel.replace(/\D/g, "").length < 5) return res.status(400).json({ error: "Numero non valido" });
    const data = { type: "call", id: Date.now(), tel, nome: String(b.nome || "").slice(0, 120), az: String(b.az || "").slice(0, 160), cid: String(b.cid || "").slice(0, 60), test: !!b.test };
    await pool.query("INSERT INTO phone_calls(user_id,id,data,at) VALUES($1,$2,$3,now()) ON CONFLICT (user_id) DO UPDATE SET id=EXCLUDED.id,data=EXCLUDED.data,at=now()", [uid(req), data.id, data]);
    // app Ponte aperta sul telefono (ha chiesto l'ultima chiamata negli ultimi 15 s): chiama lei, niente notifica di Chrome
    if ((appSeen.get(uid(req)) || 0) > Date.now() - 15000) return res.json({ ok: true, app: true, sent: 1, devices: 1 });
    res.json(Object.assign({ ok: true }, await sendAll(uid(req), data)));
  }));
  // Per la pagina /telefono aperta: l'ultima chiamata inviata (ultimi 2 minuti)
  const appSeen = new Map();
  app.get("/api/phone/last", needUser, wrap(async (req, res) => {
    if (req.query.app === "1") appSeen.set(uid(req), Date.now());
    const { rows } = await pool.query("SELECT data FROM phone_calls WHERE user_id=$1 AND at > now() - interval '2 minutes'", [uid(req)]);
    res.json({ call: rows[0] ? rows[0].data : null });
  }));
  // L'app Android in sottofondo (servizio "Ponte in ascolto") chiede con il token del telefono abbinato
  // l'ultima chiamata mandata dal computer: se risponde, la notifica di Chrome non serve più.
  const crypto = require("crypto");
  app.post("/api/phone/app-last", wrap(async (req, res) => {
    const m = String(req.headers.authorization || "").match(/^Bearer ([a-f0-9]{64})$/);
    if (!m) return res.status(401).json({ error: "Telefono non abbinato" });
    const h = crypto.createHash("sha256").update(m[1]).digest("hex");
    const { rows: d } = await pool.query("SELECT d.user_id FROM calllog_devices d JOIN users u ON u.id=d.user_id AND u.active WHERE d.token_hash=$1", [h]);
    if (!d[0]) return res.status(401).json({ error: "Telefono non abbinato" });
    const u = d[0].user_id; appSeen.set(u, Date.now()); bgSeen.set(u, Date.now());
    const { rows } = await pool.query("SELECT data FROM phone_calls WHERE user_id=$1 AND at > now() - interval '2 minutes'", [u]);
    res.json({ call: rows[0] ? rows[0].data : null });
  }));
  const bgSeen = new Map();
  return { init, bgSeen };
};
