// Pause degli SDR (scelta utente 2026-12-11): ogni intervallo senza attività di almeno 15 minuti negli orari di lavoro
// (lun-ven, 9:15-11, 11:15-13, 14-16, 16:15-18, ora di Roma) viene registrato nella tabella sdr_pause. Lo vede solo l'admin.
// Attività = eventi su contatti/aziende (click sul numero, chiamate, esiti, note, email), task chiusi, chiamate dal telefono.
const TZ = "Europe/Rome";
const SOGLIA = 15;
const SLOTS = [[9 * 60 + 15, 11 * 60], [11 * 60 + 15, 13 * 60], [14 * 60, 16 * 60], [16 * 60 + 15, 18 * 60]]; // orari di lavoro (utente 2026-12-11): pause 11-11:15, 13-14, 16-16:15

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
function calcola(mins, nowMin) {
  const out = []; if (!mins.length) return out;
  const pts = mins.slice().sort((a, b) => a - b);
  // minuti di lavoro tra due attività (le pause previste non contano): se sono almeno 15 è una pausa, anche a cavallo di una pausa prevista
  const seg = (a, b, inCorso) => { let min = 0, x0 = null, y1 = null; for (const [s0, e] of SLOTS) { const x = Math.max(a, s0), y = Math.min(b, e); if (y > x) { min += y - x; if (x0 == null) x0 = x; y1 = y; } } if (min >= SOGLIA) out.push({ da: x0, a: y1, min, inCorso: !!(inCorso && y1 === b) }); };
  for (let i = 1; i < pts.length; i++) seg(pts[i - 1], pts[i], false);
  if (nowMin != null) seg(pts[pts.length - 1], nowMin, true);
  return out;
}

module.exports = function pause({ app, pool, wrap, needAdmin }) {
  async function init() {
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
    let n = 0;
    for (const [uid, mins] of acts) {
      const P = calcola(mins, day === oggi.day ? oggi.min : 24 * 60); // giorni passati: anche l'uscita prima delle 18
      if (day !== oggi.day) P.forEach(p => { p.inCorso = false; });
      const prima = mins.length ? Math.min(...mins) : null;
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
    res.json({ from, to, soglia: SOGLIA, rows });
  }));
  // ricalcolo di giorni passati (es. ?day=2026-12-10)
  app.post("/api/admin/pause/ricalcola", needAdmin, wrap(async (req, res) => {
    const day = String((req.body || {}).day || ""); if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).json({ error: "Giorno non valido" });
    res.json({ ok: true, pause: await giro(day) });
  }));
  return { init, giro, _calcola: calcola };
};
