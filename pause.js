// Pause degli SDR (scelta utente 2026-12-11): ogni intervallo senza attività di almeno 15 minuti negli orari di lavoro
// (lun-ven, 9-11, 11:15-13, 14-16, 16:15-18, ora di Roma) viene registrato nella tabella sdr_pause. Lo vede solo l'admin.
// Attività = eventi su contatti/aziende (click sul numero, chiamate, esiti, note, email), task chiusi, chiamate dal telefono.
const TZ = "Europe/Rome";
const SOGLIA = 15;
const SLOTS0 = [[9 * 60, 11 * 60], [11 * 60 + 15, 13 * 60], [14 * 60, 16 * 60], [16 * 60 + 15, 18 * 60]]; // orari di lavoro (utente 2026-12-11, inizio alle 9 dal 2026-12-17): pause 11-11:15, 13-14, 16-16:15

function romeParts(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { day: p.year + "-" + p.month + "-" + p.day, min: (+p.hour) * 60 + (+p.minute) };
}
function festivo(day) {
  const [y, m, d] = day.split("-").map(Number); const md = m * 100 + d;
  if ([101, 106, 425, 501, 602, 815, 1101, 1208, 1225, 1226].includes(md)) return true;
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, dd = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - dd - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, mm = Math.floor((a + 11 * h + 22 * l) / 451);
  const mo = Math.floor((h + l - 7 * mm + 114) / 31), da = ((h + l - 7 * mm + 114) % 31) + 1; const p = new Date(Date.UTC(y, mo - 1, da + 1));
  return p.getUTCMonth() + 1 === m && p.getUTCDate() === d;
}
function feriale(day) { const [y, m, d] = day.split("-").map(Number); const g = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); return g !== 0 && g !== 6 && !festivo(day); }

// pause (in minuti del giorno) tra attività consecutive, tagliate sugli orari di lavoro; l'ultima è "in corso" se il giorno è oggi
// toglie dagli orari di lavoro gli intervalli [da,a] (pause messe dall'admin, es. meeting)
function togli(slots, ex) {
  let L = slots.map(x => x.slice());
  for (const [x0, x1] of ex) { const n = []; for (const [a, b] of L) { if (x1 <= a || x0 >= b) { n.push([a, b]); continue; } if (x0 > a) n.push([a, x0]); if (x1 < b) n.push([x1, b]); } L = n; }
  return L;
}
function calcola(mins, nowMin, slots) {
  const SLOTS = slots || SLOTS0;
  const out = []; if (!mins.length) return out;
  const pts = mins.slice().sort((a, b) => a - b);
  // minuti di lavoro tra due attività (le pause previste non contano): se sono almeno 15 è una pausa, anche a cavallo di una pausa prevista
  const seg = (a, b, inCorso) => { let min = 0, x0 = null, y1 = null; for (const [s0, e] of SLOTS) { const x = Math.max(a, s0), y = Math.min(b, e); if (y > x) { min += y - x; if (x0 == null) x0 = x; y1 = y; } } if (min >= SOGLIA) out.push({ da: x0, a: y1, min, inCorso: !!(inCorso && y1 === b) }); };
  for (let i = 1; i < pts.length; i++) seg(pts[i - 1], pts[i], false);
  if (nowMin != null) seg(pts[pts.length - 1], nowMin, true);
  return out;
}

module.exports = function pause({ app, pool, wrap, needAdmin, putDoc }) {
  // Pausa messa dall'admin (utente 2026-12-17): meeting fuori programma. Il tempo in pausa non conta come lavoro (né come pausa).
  async function pausaDoc() {
    const { rows: on } = await pool.query("SELECT user_id, da, by, nota FROM pause_admin WHERE a IS NULL");
    const oggi = romeParts(Date.now()).day;
    const { rows: chiuse } = await pool.query("SELECT user_id, da, a FROM pause_admin WHERE a IS NOT NULL AND a > now() - interval '30 hours' ORDER BY da");
    const doc = { attive: Object.fromEntries(on.map(r => ["u" + r.user_id, { da: r.da.toISOString(), by: r.by, nota: r.nota || "" }])),
      oggi: chiuse.filter(r => romeParts(r.a.getTime()).day === oggi).map(r => ({ uid: "u" + r.user_id, da: r.da.toISOString(), a: r.a.toISOString() })), at: new Date().toISOString() };
    if (putDoc) await putDoc("config", "pausa_admin", doc);
    return doc;
  }
  app.post("/api/admin/pausa", needAdmin, wrap(async (req, res) => {
    const b = req.body || {}; const on = !!b.on; const by = "u" + req.user.id; const nota = String(b.nota || "").slice(0, 200);
    let ids;
    if (b.tutti) ids = (await pool.query("SELECT id FROM users WHERE active AND role='sdr'")).rows.map(r => r.id);
    else ids = (Array.isArray(b.uids) ? b.uids : [b.uid]).map(u => parseInt(String(u || "").replace(/^u/, ""), 10)).filter(Boolean);
    if (!ids.length) return res.status(400).json({ error: "Nessun SDR scelto" });
    for (const id of ids) {
      if (on) await pool.query("INSERT INTO pause_admin(user_id, da, by, nota) SELECT $1, now(), $2, $3 WHERE NOT EXISTS (SELECT 1 FROM pause_admin WHERE user_id=$1 AND a IS NULL)", [id, by, nota]);
      else await pool.query("UPDATE pause_admin SET a=now(), by_fine=$2 WHERE user_id=$1 AND a IS NULL", [id, by]);
    }
    const doc = await pausaDoc();
    giro().catch(() => {});
    res.json({ ok: true, attive: doc.attive });
  }));
  // intervalli di pausa admin di un giorno, per utente, in minuti del giorno (aperta = fino ad adesso)
  async function pauseAdminDay(day) {
    const [y, m, d] = day.split("-").map(Number); const t0 = new Date(Date.UTC(y, m - 1, d) - 3 * 3600000), t1 = new Date(t0.getTime() + 30 * 3600000);
    const { rows } = await pool.query("SELECT user_id, da, a, nota FROM pause_admin WHERE da < $2 AND COALESCE(a, now()) > $1 ORDER BY da", [t0, t1]);
    const out = new Map(); const now = Date.now();
    for (const r of rows) {
      const p0 = romeParts(r.da.getTime()), p1 = romeParts(r.a ? r.a.getTime() : now);
      const da = p0.day < day ? 0 : p0.min, a = p1.day > day ? 24 * 60 : p1.min; if (a <= da && r.a) continue;
      if (!out.has(r.user_id)) out.set(r.user_id, []); out.get(r.user_id).push({ da, a: Math.max(a, da), aperta: !r.a, nota: r.nota || "" });
    }
    return out;
  }
  async function init() {
    await pool.query(`CREATE TABLE IF NOT EXISTS pause_admin (id SERIAL PRIMARY KEY, user_id INT NOT NULL, da TIMESTAMPTZ NOT NULL, a TIMESTAMPTZ, by TEXT, by_fine TEXT, nota TEXT)`);
    await pool.query("CREATE INDEX IF NOT EXISTS pause_admin_u ON pause_admin(user_id, da)");
    setTimeout(() => pausaDoc().catch(e => console.error("pausa admin", e.message)), 15000);
    await pool.query(`CREATE TABLE IF NOT EXISTS sdr_pause (
      user_id INT NOT NULL, day TEXT NOT NULL, da INT NOT NULL, a INT NOT NULL, min INT NOT NULL, in_corso BOOLEAN NOT NULL DEFAULT false,
      prima INT, at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (user_id, day, da))`);
    setTimeout(() => giro().catch(e => console.error("pause", e.message)), 20000);
    setInterval(() => giro().catch(e => console.error("pause", e.message)), 5 * 60000);
  }

  // ricalcola le pause di un giorno (default oggi) per tutti gli SDR attivi
  async function giro(day) {
    const now = Date.now(); const oggi = romeParts(now);
    day = day || oggi.day; if (!feriale(day)) return 0;
    const { rows: us } = await pool.query("SELECT id FROM users WHERE active AND role='sdr'");
    if (!us.length) return 0;
    const acts = new Map(us.map(u => [u.id, []]));
    const add = (uid, ms) => { const id = parseInt(String(uid || "").replace(/^u/, ""), 10); const L = acts.get(id); if (!L || !ms) return; const p = romeParts(ms); if (p.day === day) L.push(p.min); };
    const like = "%" + day + "%";
    const { rows: st } = await pool.query("SELECT data FROM docs WHERE col IN ('stato','aziende') AND NOT deleted AND data::text LIKE $1", [like]);
    for (const r of st) for (const e of (r.data.storico || [])) if (e && e.by && !e.imp && e.at) add(e.by, Date.parse(e.at));
    const { rows: tk } = await pool.query("SELECT data->>'fattoAt' f, COALESCE(data->>'fattoDa', data->>'by') u FROM docs WHERE col='task' AND NOT deleted AND COALESCE(data->>'fattoAt','') LIKE $1", [like]);
    for (const t of tk) add(t.u, Date.parse(t.f));
    const [y, m, d] = day.split("-").map(Number); const t0 = Date.UTC(y, m - 1, d) - 3 * 3600000, t1 = t0 + 30 * 3600000;
    const { rows: cl } = await pool.query("SELECT user_id, ts::bigint ts FROM calllog_raw WHERE ts BETWEEN $1 AND $2", [t0, t1]).catch(() => ({ rows: [] }));
    for (const c of cl) add("u" + c.user_id, Number(c.ts));
    let n = 0; const PA = await pauseAdminDay(day);
    for (const [uid, mins] of acts) {
      // pause dell'admin: fuori dagli orari di lavoro, e il loro inizio e fine valgono come attività (le pause non le scavalcano)
      const ex = (PA.get(uid) || []).map(x => [x.da, x.a]);
      const prima0 = mins.length ? Math.min(...mins) : null;
      if (prima0 != null) for (const [x0, x1] of ex) { if (x0 >= prima0) mins.push(x0); if (x1 >= prima0 && x1 < (day === oggi.day ? oggi.min : 24 * 60)) mins.push(x1); }
      const P = calcola(mins, day === oggi.day ? oggi.min : 24 * 60, ex.length ? togli(SLOTS0, ex) : null); // giorni passati: anche l'uscita prima delle 18
      if (day !== oggi.day) P.forEach(p => { p.inCorso = false; });
      const prima = prima0;
      await pool.query("DELETE FROM sdr_pause WHERE user_id=$1 AND day=$2", [uid, day]);
      for (const p of P) { await pool.query("INSERT INTO sdr_pause(user_id,day,da,a,min,in_corso,prima) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING", [uid, day, p.da, p.a, p.min, p.inCorso, prima]); n++; }
      if (!P.length && prima != null) await pool.query("INSERT INTO sdr_pause(user_id,day,da,a,min,in_corso,prima) VALUES($1,$2,-1,-1,0,false,$3) ON CONFLICT DO NOTHING", [uid, day, prima]);
    }
    return n;
  }

  // elenco per l'admin: ?from=yyyy-mm-dd&to=yyyy-mm-dd (default oggi). Riga da=-1 = giorno senza pause (serve per la prima attività)
  app.get("/api/admin/pause", needAdmin, wrap(async (req, res) => {
    const oggi = romeParts(Date.now()).day; const re = /^\d{4}-\d{2}-\d{2}$/;
    const from = re.test(req.query.from || "") ? req.query.from : oggi, to = re.test(req.query.to || "") ? req.query.to : from;
    if (from <= oggi && oggi <= to) await giro(oggi).catch(() => {});
    const { rows } = await pool.query("SELECT 'u'||user_id AS uid, day, da, a, min, in_corso, prima FROM sdr_pause WHERE day BETWEEN $1 AND $2 ORDER BY day DESC, user_id, da", [from, to]);
    const { rows: adm } = await pool.query("SELECT 'u'||user_id AS uid, da, a, by, nota FROM pause_admin WHERE da < ($2::date + 2) AND COALESCE(a, now()) > ($1::date - 1) ORDER BY da", [from, to]);
    const admin = adm.map(r => { const p0 = romeParts(r.da.getTime()), p1 = romeParts(r.a ? r.a.getTime() : Date.now()); return { uid: r.uid, day: p0.day, da: p0.min, a: p1.day === p0.day ? p1.min : 24 * 60, aperta: !r.a, by: r.by, nota: r.nota || "" }; }).filter(x => x.day >= from && x.day <= to);
    res.json({ from, to, soglia: SOGLIA, rows, admin });
  }));
  // ricalcolo di giorni passati (es. ?day=2026-12-10)
  app.post("/api/admin/pause/ricalcola", needAdmin, wrap(async (req, res) => {
    const day = String((req.body || {}).day || ""); if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).json({ error: "Giorno non valido" });
    res.json({ ok: true, pause: await giro(day) });
  }));
  return { init, giro, _calcola: calcola, _togli: togli };
};
