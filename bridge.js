"use strict";
// Ponte con Attio senza chiave API: un agente con il connettore Attio dell'utente
// legge da qui cosa inviare (outbox), conferma (ack) e porta dentro demo e task degli AE (inbox).
// Protetto da BRIDGE_TOKEN (header Authorization: Bearer <token>).
const crypto = require("crypto");

const LC = { nr: "Non risponde", ric: "Richiamare", int: "Interessato", demo: "Demo fissata", app: "Demo fissata", no: "Non interessato", nref: "Referente non corretto", err: "Numero errato", nt: "No target", priv: "Numero privato", li: "Inviato msg LinkedIn", lic: "Richiesto collegamento LinkedIn" };
const LA = { in: "In lavorazione", int: "Interessata", demo: "Demo fissata", no: "Non interessata", nt: "Non in target", chiusa: "Chiusa" };
const LCH = { vinta: "Vinto", persa: "Perso", nonposs: "Non lavorabile", altro: "Altro" };
const TZ = process.env.TZ_CRM || "Europe/Rome";

function domainOf(url) {
  if (!url) return "";
  try { return new URL(/^https?:/i.test(url) ? url : "https://" + url).hostname.replace(/^www\./i, "").toLowerCase(); } catch (e) { return ""; }
}
function fmtRome(iso) { try { return new Date(iso).toLocaleString("it-IT", { timeZone: TZ, weekday: "short", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }); } catch (e) { return iso; } }
function romeDay(iso) { try { return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso)); } catch (e) { return ""; } }
function romeTime(iso) { try { return new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso)); } catch (e) { return ""; } }

module.exports = function bridge({ app, pool, putDoc, wrap, romeToISO, ensureAzContatto, assignMany }) {
  const TOKEN = () => (process.env.BRIDGE_TOKEN || "").trim();
  const auth = (req, res, next) => {
    const t = TOKEN(); const got = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!t || got.length !== t.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(t))) return res.status(401).json({ error: "Token del ponte non valido" });
    next();
  };
  const meta = async (k, v) => { await pool.query("INSERT INTO meta(key,value) VALUES($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [k, v]); };

  async function allContacts() {
    const { rows } = await pool.query("SELECT data FROM docs WHERE col='contatti' AND NOT deleted");
    const out = []; rows.forEach(r => out.push(...(r.data.items || []))); return out;
  }
  async function link(kind, id) { const { rows } = await pool.query("SELECT attio_id FROM attio_links WHERE kind=$1 AND local_id=$2", [kind, id]); return rows[0] ? rows[0].attio_id : null; }

  // No show senza azienda in Ponte: crea azienda e contatto dalla demo (o dal task Attio), li assegna al BDR sulla campagna
  // e collega task e demo. prova=true: non scrive niente, dice cosa farebbe.
  async function collegaNoShow(tid, t, prova) {
    if (!ensureAzContatto || !t || t.aid || !t.by) return null;
    let demo = null, demoId = t.demo || ((String(tid).match(/^(?:noshow|dsdr)_(d_[^_]+(?:-[^_]+)*)_/) || [])[1]);
    if (demoId) { const { rows } = await pool.query("SELECT data FROM docs WHERE col='demo' AND id=$1 AND NOT deleted", [demoId]); demo = rows[0] ? rows[0].data : null; }
    const att = t.att || {};
    const nome = (demo && demo.azienda) || att.company_name || ""; if (!nome) return { tid, motivo: "nessun nome azienda" };
    const pc = demo && demo.contatto ? { nome: demo.contatto.nome, email: demo.contatto.email, tel: demo.contatto.tel } : { nome: att.person_name, email: att.person_email };
    const campagna = t.campagna || (demo && (demo.prodotti || [])[0]) || "Generale";
    const plan = { tid, azienda: nome, contatto: pc.nome || "", conTel: !!pc.tel, sdr: t.by, campagna, demo: demoId || null };
    if (prova) return plan;
    const r = await ensureAzContatto({ nome, web: (demo && demo.dominio) || att.company_domain || "", persona: pc, uid: t.by, campagna, by: "attio", fonte: "attio" });
    if (!r) return plan;
    await putDoc("task", tid, Object.assign({}, t, { aid: r.aid, cid: r.cid || t.cid || null, campagna }));
    if (demo && demoId && !demo.aid) await putDoc("demo", demoId, Object.assign({}, demo, { aid: r.aid, cid: demo.cid || r.cid || null }));
    if (demo && demo.company_id) await saveLink("company", r.aid, demo.company_id);
    return Object.assign(plan, { aid: r.aid, cid: r.cid, nuovaAzienda: r.nuovaAz });
  }
  // Chi riprende le demo saltate: config "sostituti" {u8:"u7", default:"u7"} (Francesca sostituisce Giorgia; senza BDR -> default)
  async function sostituti() {
    const { rows } = await pool.query("SELECT data FROM docs WHERE col='config' AND id='sostituti' AND NOT deleted");
    return rows[0] ? rows[0].data : { u7: ["u5", "u6"], u8: ["u5", "u6"], default: ["u5", "u6"] };
  }
  // BDR i cui rifissaggi e richiami NON vanno su Ponte (utente 2026-12-22: Gaetano, u9). config "sync_esclusi" {uids:[...]}
  async function esclusi() { const { rows } = await pool.query("SELECT data FROM docs WHERE col='config' AND id='sync_esclusi' AND NOT deleted"); return (rows[0] && Array.isArray(rows[0].data.uids)) ? rows[0].data.uids : ["u9"]; }
  // un sostituto può essere una lista (utente 2026-12-22: metà a Filippo, metà a Denise): scelta fissa per demo/task (hash dell'id)
  const hashId = t => { let h = 0; for (const ch of String(t)) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return h; };
  const pickSost = (v, id) => Array.isArray(v) ? (v.length ? v[hashId(id) % v.length] : null) : (v || null);
  const STATI_REC = ["saltata", "riprogrammare", "annullata"];
  // Regola utente 2026-12-11: per i no show si legge la nota di Attio (scritta da AE/BDR, non da Calic).
  // La nota più recente che dice qualcosa decide: "annullata definitivamente / non rifissare / non interessato" -> niente task,
  // demo annullata; "rifissare / riprogrammare / recuperare" -> task. Nessuna indicazione -> task (come prima).
  const RE_DEF = /definitiv|non\s+(?:va|vanno|è\s+da|e'\s+da|da|deve\s+essere|devono\s+essere)\s+(?:rifissa|riprogramm|ripianific|recuper|richiama|ricontatt)|non\s+(?:rifissa|riprogramm|ripianific|recuper|ricontatt|richiama)\w*|nessun\s+(?:task|recupero|interesse)|non\s+(?:è\s+|e'\s+|sono\s+)?(?:più\s+)?interessat|non\s+(?:gli|le)\s+interessa|non\s+serve\s+(?:il\s+)?task|da\s+chiudere|\bclosed?\s+lost\b|\bnot\s+interested\b|\bdo\s+not\s+reschedule\b/i;
  const RE_RIF = /rifissa|riprogramm|ripianific|recuper|richiama|ricontatt|resched|nuova\s+data|da\s+risentire/i;
  function decisioneNota(doc) {
    const note = (doc.note || []).filter(n => !/^\s*(calic\b|rendez-vous calic)/i.test(n.title || ""));
    for (const n of note) { // già ordinate dalla più recente
      const t = (n.title || "") + " " + (n.content || "");
      if (RE_DEF.test(t)) return { def: true, at: n.at || "", testo: t.replace(/\s+/g, " ").trim().slice(0, 300) };
      if (RE_RIF.test(t)) return { def: false, at: n.at || "", testo: t.replace(/\s+/g, " ").trim().slice(0, 300) };
    }
    return null;
  }
  // applica la decisione al doc della demo (true se è cambiato qualcosa)
  function applicaDecisione(doc) {
    if (!STATI_REC.includes(doc.stato) && !doc.definitiva) return false;
    const d = STATI_REC.includes(doc.stato) || doc.definitiva ? decisioneNota(doc) : null;
    if (d && d.def) { if (doc.stato === "annullata" && doc.definitiva) return false; doc.statoOrig = doc.stato; doc.stato = "annullata"; doc.definitiva = true; doc.motivoDef = d.testo; doc.motivoDefAt = d.at; return true; }
    if (doc.definitiva) { delete doc.definitiva; delete doc.motivoDef; delete doc.motivoDefAt; if (doc.statoOrig) { doc.stato = doc.statoOrig; delete doc.statoOrig; } return true; }
    return false;
  }
  // Ogni demo no show / da riprogrammare / annullata ha un task aperto di ripresa appuntamento, con azienda e contatto in Ponte.
  // Un task già aperto per quella demo va bene (se è di un BDR sostituito passa al sostituto). prova=true: non scrive.
  async function ensureRecupero(id, doc, prova, sost) {
    if (doc && doc.nascosta) return null; // demo di prova tolta da Ponte
    if (!doc || !STATI_REC.includes(doc.stato)) return null;
    // demo annullata definitivamente dalla nota di Attio: nessun task, e quelli aperti si chiudono
    if (!doc.definitiva && decisioneNota(doc) && decisioneNota(doc).def) { const d2 = Object.assign({}, doc); if (applicaDecisione(d2)) { if (!prova) { d2.storia = (doc.storia || []).concat([{ stato: "annullata", at: new Date().toISOString(), meeting: doc.meeting || "", definitiva: true }]).slice(-20); d2.statoAt = new Date().toISOString(); await putDoc("demo", id, d2); } doc = d2; } }
    if (doc.definitiva) {
      const { rows: tk } = await pool.query("SELECT id,data FROM docs WHERE col='task' AND NOT deleted AND (id LIKE $1 OR id LIKE $2 OR data->>'demo'=$3) AND COALESCE(data->>'fatto','false')<>'true'", ["noshow\\_" + id + "\\_%", "drec\\_" + id + "\\_%", id]);
      if (!prova) for (const t of tk) await putDoc("task", t.id, Object.assign({}, t.data, { fatto: true, fattoAt: new Date().toISOString(), chiusoAuto: "demo annullata definitivamente (nota Attio)" }));
      return { demo: id, azienda: doc.azienda || doc.nome, stato: "annullata", definitiva: true, motivo: doc.motivoDef, taskChiusi: tk.map(t => t.id) };
    }
    sost = sost || await sostituti();
    if (doc.stato === "annullata" && !doc.sdr) return null; // annullate senza BDR (prenotate dal sito): niente task
    if (doc.sdr && (await esclusi()).includes(doc.sdr)) return null; // rifissaggi di questo BDR fuori da Ponte
    const target = pickSost(sost[doc.sdr], id) || doc.sdr || pickSost(sost.default, id) || null; if (!target) return { demo: id, motivo: "nessun BDR" };
    const { rows: tk } = await pool.query("SELECT id,data FROM docs WHERE col='task' AND NOT deleted AND (id LIKE $1 OR id LIKE $2 OR data->>'demo'=$3)", ["noshow\\_" + id + "\\_%", "drec\\_" + id + "\\_%", id]);
    const aperti = tk.filter(r => !r.data.fatto);
    const res = { demo: id, azienda: doc.azienda || doc.nome, stato: doc.stato, sdr: doc.sdr || null, a: target };
    if (aperti.length) {
      const t = aperti[0]; res.task = t.id;
      if (t.data.by !== target && (sost[t.data.by] || !t.data.by)) { res.spostato = t.data.by; if (!prova) await putDoc("task", t.id, Object.assign({}, t.data, { by: target, byPrima: t.data.by })); }
      if (!t.data.aid && !prova) { try { await collegaNoShow(t.id, Object.assign({}, t.data, { by: target })); res.collegato = true; } catch (e) { res.errore = e.message; } }
      return res;
    }
    const tid = "noshow_" + id + "_" + String(doc.meeting || "").replace(/-/g, "");
    if (tk.find(r => r.id === tid)) return Object.assign(res, { motivo: "task già fatto" });
    res.task = tid; res.creato = true; if (prova) return res;
    const task = { tipo: "noshow", demo: id, testo: (doc.stato === "saltata" ? "No show: riprendere l'appuntamento · " : doc.stato === "annullata" ? "Demo annullata: prova a recuperarla · " : "Demo da riprogrammare: riprendere l'appuntamento · ") + (doc.azienda || doc.nome) + (doc.meeting ? " (era il " + doc.meeting.split("-").reverse().join("/") + ")" : ""),
      giorno: romeDay(new Date().toISOString()), ora: "", momento: "mattina", campagna: ((doc.prodotti || [])[0] || ""), fatto: false, by: target, assegnatoDa: doc.ae || null, creato: new Date().toISOString(), aid: doc.aid || null, cid: doc.cid || null, noAttio: true, origine: "attio", url: doc.url || "" };
    await putDoc("task", tid, task);
    if (!task.aid) { try { await collegaNoShow(tid, task); } catch (e) { res.errore = e.message; } }
    return res;
  }
  app.post("/api/bridge/recuperi", auth, wrap(async (req, res) => {
    const prova = req.query.prova === "1"; const sost = await sostituti();
    const { rows } = await pool.query("SELECT id,data FROM docs WHERE col='demo' AND NOT deleted");
    const out = []; for (const r of rows) { try { const x = await ensureRecupero(r.id, r.data, prova, sost); if (x) out.push(x); } catch (e) { out.push({ demo: r.id, errore: e.message }); } }
    res.json({ prova, sostituti: sost, out });
  }));
  // Sposta i recuperi aperti (no show, demo da rifissare) di un BDR assente su altri BDR, a metà; l'azienda viene assegnata anche a loro.
  // Body {from:"u7", to:["u5","u6"], sostituti:true} (sostituti: aggiorna anche la regola per i prossimi). ?prova=1 a secco.
  app.post("/api/bridge/sposta-recuperi", auth, wrap(async (req, res) => {
    const prova = req.query.prova === "1"; const b = req.body || {}; const from = String(b.from || ""); const to = (Array.isArray(b.to) ? b.to : []).map(String).filter(u => /^u\d+$/.test(u));
    if (!/^u\d+$/.test(from) || !to.length) return res.status(400).json({ error: "from e to obbligatori" });
    const { rows } = await pool.query("SELECT id,data FROM docs WHERE col='task' AND NOT deleted AND data->>'by'=$1 AND COALESCE(data->>'fatto','false')<>'true' AND (data->>'tipo'='noshow' OR id LIKE 'noshow\\_%' OR id LIKE 'drec\\_%' OR id LIKE 'hsrec\\_%' OR COALESCE(data->>'demo','')<>'') ORDER BY data->>'giorno', id", [from]);
    const out = []; const per = {}; let i = 0;
    for (const r of rows) {
      const u = to[i++ % to.length]; per[u] = (per[u] || 0) + 1; out.push({ id: r.id, a: u, aid: r.data.aid || null, giorno: r.data.giorno });
      if (prova) continue;
      await putDoc("task", r.id, Object.assign({}, r.data, { by: u, byPrima: from, spostatoAt: new Date().toISOString() }));
      if (r.data.aid && assignMany) await assignMany([r.data.aid], u, "sposta-recuperi", r.data.campagna || "Generale");
    }
    if (!prova && b.sostituti) { const sv = await sostituti(); const ns = Object.assign({}, sv, { [from]: to, default: to }); for (const k of Object.keys(ns)) if (ns[k] === from || (Array.isArray(ns[k]) && ns[k].includes(from))) ns[k] = to; await putDoc("config", "sostituti", ns); }
    res.json({ prova, n: out.length, per, out });
  }));
  // Task già in Ponte dei BDR esclusi (da Attio o di recupero): ?prova=1 li conta, senza li chiude (chiusoAuto)
  app.post("/api/bridge/esclusi-chiudi", auth, wrap(async (req, res) => {
    const prova = req.query.prova === "1"; const E = await esclusi();
    const { rows } = await pool.query("SELECT id,data FROM docs WHERE col='task' AND NOT deleted AND data->>'by' = ANY($1) AND COALESCE(data->>'fatto','false')<>'true' AND (id LIKE 'attio\\_%' OR id LIKE 'noshow\\_%' OR id LIKE 'drec\\_%' OR data->>'tipo'='noshow' OR data->>'origine'='attio')", [E]);
    if (!prova) for (const r of rows) await putDoc("task", r.id, Object.assign({}, r.data, { fatto: true, fattoAt: new Date().toISOString(), chiusoAuto: "fuori da Ponte: richiami e rifissaggi di questo BDR solo su Attio" }));
    res.json({ prova, esclusi: E, n: rows.length, task: rows.map(r => ({ id: r.id, by: r.data.by, tipo: r.data.tipo, testo: String(r.data.testo || "").slice(0, 80), giorno: r.data.giorno })) });
  }));
  // Togli tutto a un BDR (utente 2026-12-22, Francesca): {from, mappa:{<slug campagna>:uid}, prova}
  // Sposta le assegnazioni (assignMany sposta) per campagna e TUTTI i suoi task aperti secondo la campagna del task
  // (o, se manca, l'unica campagna in cui l'azienda è assegnata a lui). Lo storico resta a suo nome.
  app.post("/api/bridge/sposta-bdr", auth, wrap(async (req, res) => {
    const B = req.body || {}; const prova = req.query.prova === "1"; const from = String(B.from || ""); const mappa = B.mappa || {};
    if (!from || !Object.keys(mappa).length) return res.status(400).json({ error: "from e mappa" });
    const slug = v => String(v || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    // pulizia una tantum: assegnazioni nate col nome campagna sbagliato ("[object Object]") il 22/12
    if (!prova) await pool.query("UPDATE docs SET deleted=true, data='{}'::jsonb, seq=nextval('docs_seq'), updated_at=now() WHERE col='assegna' AND NOT deleted AND id LIKE '%@object-object:%'");
    const { rows: as } = await pool.query("SELECT id, data->>'campagna' campagna FROM docs WHERE col='assegna' AND NOT deleted AND data->>'uid'=$1", [from]);
    const campAz = new Map(); const gruppi = {}; const fuori = {};
    for (const r of as) { const aid = r.id.split("@")[0]; const cs = (r.id.split("@")[1] || "").split(":")[0]; (campAz.get(aid) || campAz.set(aid, new Set()).get(aid)).add(cs);
      const to = mappa[cs]; if (!to) { fuori[cs] = (fuori[cs] || 0) + 1; continue; } const k = to + "|" + (r.campagna || cs); (gruppi[k] = gruppi[k] || []).push(aid); }
    const { rows: ts } = await pool.query("SELECT id,data FROM docs WHERE col='task' AND NOT deleted AND data->>'by'=$1 AND COALESCE(data->>'fatto','false')<>'true'", [from]);
    const mosse = []; const senza = [];
    for (const t of ts) { let cs = t.data.campagna ? slug(t.data.campagna) : ""; if (!cs && t.data.aid && campAz.has(t.data.aid) && campAz.get(t.data.aid).size === 1) cs = [...campAz.get(t.data.aid)][0];
      const to = mappa[cs]; if (to) mosse.push([t, to]); else senza.push({ id: t.id, tipo: t.data.tipo, testo: String(t.data.testo || "").slice(0, 70), campagna: t.data.campagna || null, aid: t.data.aid || null }); }
    const perAz = {}; Object.keys(gruppi).forEach(k => perAz[k] = gruppi[k].length); const perTask = {}; mosse.forEach(([, u]) => perTask[u] = (perTask[u] || 0) + 1);
    if (!prova) {
      for (const k of Object.keys(gruppi)) await assignMany(gruppi[k], k.split("|")[0], "bridge", { campagna: k.slice(k.indexOf("|") + 1), sposta: true });
      const c = await pool.connect();
      try { await c.query("BEGIN");
        for (const [t, to] of mosse) { const cur = (await c.query("SELECT data FROM docs WHERE col='task' AND id=$1 AND NOT deleted", [t.id])).rows[0]; if (!cur || cur.data.by !== from) continue; await putDoc("task", t.id, Object.assign({}, cur.data, { by: to, byPrima: from }), c); }
        await c.query("COMMIT"); } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
    }
    res.json({ prova, aziende: perAz, fuoriMappa: fuori, task: perTask, senzaCampagna: senza.length, senza: senza.slice(0, 40), backup: prova ? { assegna: as.map(r => r.id), task: ts.map(t => t.id) } : undefined });
  }));
  // Ripristina assegnazioni tolte per errore: {aids, escludi:[uid], dopo: ISO, prova}
  app.post("/api/bridge/assegna-ripristina", auth, wrap(async (req, res) => {
    const B = req.body || {}; const prova = req.query.prova === "1"; const aids = (B.aids || []).map(String); const escl = (B.escludi || []).map(String);
    const { rows } = await pool.query("SELECT id FROM docs WHERE col='assegna' AND deleted AND updated_at > $1 AND split_part(id,'@',1) = ANY($2) AND id NOT LIKE '%@object-object:%'", [B.dopo, aids]);
    const { rows: nomi } = await pool.query("SELECT DISTINCT split_part(split_part(id,'@',2),':',1) s, data->>'campagna' n FROM docs WHERE col='assegna' AND NOT deleted AND data->>'campagna' IS NOT NULL");
    const nm = new Map(nomi.map(r => [r.s, r.n])); const out = [];
    for (const r of rows) { const [aid, slot] = r.id.split("@"); const [cs, uid] = slot.split(":"); if (!uid || escl.includes(uid)) continue;
      const vivo = (await pool.query("SELECT 1 FROM docs WHERE col='assegna' AND id=$1 AND NOT deleted", [r.id])).rows[0]; if (vivo) continue;
      out.push(r.id); if (!prova) await putDoc("assegna", r.id, { uid, aid, camp: slot, campagna: nm.get(cs) || cs, at: new Date().toISOString(), by: "ripristino" }); }
    res.json({ prova, n: out.length, ids: out });
  }));
  // Assegna aziende da qui: {aids, uid, campagna, rimuovi} (stessa logica di /api/assign, senza sposta)
  app.post("/api/bridge/assegna", auth, wrap(async (req, res) => {
    const B = req.body || {}; const aids = (B.aids || []).map(String).filter(a => /^[A-Za-z0-9_-]{1,40}$/.test(a));
    if (!aids.length || !B.uid) return res.status(400).json({ error: "aids e uid" });
    await assignMany(aids, String(B.uid), "bridge", { campagna: String(B.campagna || "Generale"), rimuovi: !!B.rimuovi });
    res.json({ ok: true, n: aids.length });
  }));
  // Unisce lo stato di una vista campagna in un'altra (es. generale:u5 -> signitic:u5) quando si cambia campagna a un'azienda:
  // {aids, from, to, prova}. Storico unito e ordinato, esito/richiamo dalla vista più recente, la vista vecchia viene tolta.
  app.post("/api/bridge/slot-unisci", auth, wrap(async (req, res) => {
    const B = req.body || {}; const prova = req.query.prova === "1"; const aids = (B.aids || []).map(String); const from = String(B.from || ""), to = String(B.to || "");
    if (!aids.length || !from || !to || from === to) return res.status(400).json({ error: "aids, from, to" });
    const { rows } = await pool.query("SELECT col,id,data FROM docs WHERE NOT deleted AND col IN ('aziende','stato') AND split_part(id,'@',2)=$1 AND (split_part(id,'@',1) = ANY($2) OR data->>'aid' = ANY($2))", [from, aids]);
    const out = [];
    for (const r of rows) {
      const base = r.id.split("@")[0], nid = base + "@" + to;
      const cur = (await pool.query("SELECT data FROM docs WHERE col=$1 AND id=$2 AND NOT deleted", [r.col, nid])).rows[0];
      const a = r.data, b = cur ? cur.data : null;
      const storico = ((a.storico || []).concat(b ? (b.storico || []) : [])).sort((x, y) => String(x.at).localeCompare(String(y.at)));
      const newer = b && String(b.ultimo || "") > String(a.ultimo || "") ? b : a;
      const doc = Object.assign({}, a, b || {}, { storico, camp: to }, { esito: newer.esito || (b && b.esito) || a.esito || "", richiamo: newer.richiamo || "", ultimo: newer.ultimo || a.ultimo || "", by: newer.by || a.by || null, tentativi: (a.tentativi || 0) + (b ? (b.tentativi || 0) : 0) });
      if (a.stella || (b && b.stella)) doc.stella = true;
      if (b && b.campagna) doc.campagna = b.campagna; else if (B.campagna) doc.campagna = String(B.campagna);
      out.push({ col: r.col, da: r.id, a: nid, eventi: storico.length, esito: doc.esito, esisteva: !!b });
      if (!prova) { await putDoc(r.col, nid, doc); await pool.query("UPDATE docs SET deleted=true, data='{}'::jsonb, seq=nextval('docs_seq'), updated_at=now() WHERE col=$1 AND id=$2", [r.col, r.id]); }
    }
    res.json({ prova, n: out.length, out, backup: prova ? rows : undefined });
  }));
  // Cede N aziende MAI lavorate (nessuno storico su nessuna vista dell'azienda e dei suoi contatti) da un BDR a un altro su una campagna:
  // {from, to, campagna, n, prova}. Toglie solo a "from", passa i suoi task aperti di quelle aziende.
  app.post("/api/bridge/cedi", auth, wrap(async (req, res) => {
    const B = req.body || {}; const prova = req.query.prova === "1"; const from = String(B.from || ""), to = String(B.to || ""); const campagna = String(B.campagna || ""); const n = Math.min(500, parseInt(B.n, 10) || 0);
    const cs = campagna.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (!from || !to || !cs || !n) return res.status(400).json({ error: "from, to, campagna, n" });
    const { rows: as } = await pool.query("SELECT id FROM docs WHERE col='assegna' AND NOT deleted AND id LIKE $1", ["%@" + cs + ":" + from]);
    const { rows: alt } = await pool.query("SELECT split_part(id,'@',1) aid, count(*)::int k FROM docs WHERE col='assegna' AND NOT deleted GROUP BY 1");
    const nAss = new Map(alt.map(r => [r.aid, r.k]));
    // ignora: lavoro di questi BDR non conta (es. ridare a Francesca le aziende che aveva toccato solo lei)
    const ign = new Set((B.ignora || []).map(String));
    const { rows: w } = await pool.query("SELECT col, id, data->>'aid' aid, data->'storico' st, data->>'esito' es, data->>'by' by FROM docs WHERE col IN ('aziende','stato') AND NOT deleted AND (jsonb_array_length(COALESCE(data->'storico','[]'::jsonb)) > 0 OR COALESCE(data->>'esito','')<>'')");
    const lav = new Set();
    for (const r of w) { const aid = r.col === "aziende" ? r.id.split("@")[0] : r.aid; const st = Array.isArray(r.st) ? r.st : [];
      if (st.some(e => !ign.has(String(e.by || ""))) || (!st.length && r.es && !ign.has(String(r.by || "")))) lav.add(aid); }
    let cand = as.map(r => r.id.split("@")[0]).filter(a => !lav.has(a));
    cand.sort((x, y) => (nAss.get(x) || 0) - (nAss.get(y) || 0) || x.localeCompare(y, undefined, { numeric: true }));
    const pick = cand.slice(0, n); let nt = 0;
    if (!prova && pick.length) {
      await assignMany(pick, to, "bridge", { campagna });
      await assignMany(pick, from, "bridge", { campagna, rimuovi: true });
      const { rows: tk } = await pool.query("SELECT id,data FROM docs WHERE col='task' AND NOT deleted AND data->>'by'=$1 AND data->>'aid' = ANY($2) AND COALESCE(data->>'fatto','false')<>'true'", [from, pick]);
      for (const t of tk) { await putDoc("task", t.id, Object.assign({}, t.data, { by: to, byPrima: from })); nt++; }
    }
    res.json({ prova, disponibili: cand.length, spostate: pick.length, task: nt, aids: pick });
  }));
  // Copia il lavoro di un BDR (from) nelle viste di chi ha preso le sue aziende (utente 30/12, Francesca -> Denise/Filippo).
  // Eventi copiati con copia:from e imp:true (fuori da statistiche e Attio). Esito del nuovo BDR tenuto se più recente. ?prova=1
  app.post("/api/bridge/copia-vista", auth, wrap(async (req, res) => {
    const B = req.body || {}; const prova = req.query.prova === "1"; const from = String(B.from || ""); if (!from) return res.status(400).json({ error: "from" });
    const { rows: as } = await pool.query("SELECT id FROM docs WHERE col='assegna' AND NOT deleted"); const ass = new Set(as.map(r => r.id));
    const per = new Map(); for (const id of ass) { const [aid, slot] = id.split("@"); if (slot) (per.get(aid) || per.set(aid, []).get(aid)).push(slot); }
    const { rows: src } = await pool.query("SELECT col,id,data FROM docs WHERE col IN ('aziende','stato') AND NOT deleted AND id LIKE $1 AND (jsonb_array_length(COALESCE(data->'storico','[]'::jsonb)) > 0 OR COALESCE(data->>'esito','')<>'')", ["%:" + from]);
    const out = []; const backup = [];
    for (const r of src) {
      const base = r.id.split("@")[0], slot = r.id.split("@")[1], cs = slot.split(":")[0]; const aid = r.col === "aziende" ? base : r.data.aid; if (!aid) continue;
      if (ass.has(aid + "@" + slot)) continue; // l'azienda è ancora sua
      const targets = (per.get(aid) || []).filter(x => x.split(":")[0] === cs && x.split(":")[1] !== from);
      const a = r.data; const evs = (a.storico || []).filter(e => !e.copia);
      for (const t of targets) {
        const nid = base + "@" + t; const cur = (await pool.query("SELECT data FROM docs WHERE col=$1 AND id=$2 AND NOT deleted", [r.col, nid])).rows[0]; const b = cur ? cur.data : null;
        const old = b ? (b.storico || []) : []; const key = e => e.at + "|" + e.by + "|" + (e.tipo || "");
        const have = new Set(old.map(key)); const add = evs.filter(e => !have.has(key(e))).map(e => Object.assign({}, e, { copia: from, imp: true }));
        if (!add.length && b && (b.esito || !a.esito)) continue;
        const own = b && b.esito && String(b.ultimo || "") >= String(a.ultimo || "");
        const doc = Object.assign({}, a, b || {}, { storico: old.concat(add).sort((x, y) => String(x.at).localeCompare(String(y.at))), camp: t, copiaDa: from });
        delete doc.stella; if (b && b.stella) { doc.stella = true; doc.stellaAt = b.stellaAt; doc.stellaBy = b.stellaBy; }
        if (!own) { for (const f of ["esito", "richiamo", "richiamoOra", "chiusura", "noCamp"]) if (a[f] !== undefined) doc[f] = a[f]; doc.ultimo = a.ultimo || doc.ultimo || ""; doc.by = a.by || doc.by || null; if (a.soppresso) { doc.soppresso = true; doc.soppressoAt = a.soppressoAt; doc.soppressoDa = a.soppressoDa; } }
        doc.tentativi = Math.max(a.tentativi || 0, b ? (b.tentativi || 0) : 0);
        if (b && b.campagna) doc.campagna = b.campagna;
        out.push({ col: r.col, da: r.id, a: nid, eventi: add.length, esito: doc.esito || "", tenutoSuo: !!own, esisteva: !!b });
        if (b) backup.push({ col: r.col, id: nid, data: b });
        if (!prova) await putDoc(r.col, nid, doc);
      }
    }
    const per2 = {}; for (const x of out) { const u = x.a.split(":").pop(); const k = u + " " + x.col; per2[k] = (per2[k] || 0) + 1; }
    res.json({ prova, n: out.length, per: per2, tenutiSuoi: out.filter(x => x.tenutoSuo).length, esempi: out.slice(0, 15), backup: prova ? backup : undefined });
  }));
  // Elementi della coda verso Attio da non ritentare più: {ids:[...]} -> status skipped
  app.post("/api/bridge/coda-salta", auth, wrap(async (req, res) => {
    const ids = (Array.isArray((req.body || {}).ids) ? req.body.ids : []).map(Number).filter(Boolean);
    const r = await pool.query("UPDATE attio_queue SET status='skipped', last_error=COALESCE(last_error,'')||' · non ritentare (utente)' WHERE id = ANY($1) AND status<>'done' RETURNING id,kind,status", [ids]);
    res.json({ ok: true, rows: r.rows });
  }));
  app.post("/api/bridge/collega-noshow", auth, wrap(async (req, res) => {
    const prova = req.query.prova === "1";
    const { rows } = await pool.query("SELECT id,data FROM docs WHERE col='task' AND NOT deleted AND data->>'tipo'='noshow' AND COALESCE(data->>'fatto','false')<>'true' AND COALESCE(data->>'aid','')=''");
    const out = []; for (const r of rows) { try { out.push(await collegaNoShow(r.id, r.data, prova)); } catch (e) { out.push({ tid: r.id, errore: e.message }); } }
    res.json({ prova, n: out.length, out });
  }));
  // Import una tantum di contatti già lavorati (es. file HubSpot "da rifissare"): azienda + contatto (senza doppioni),
  // assegnati a uid sulla campagna, nota con lo storico e task di richiamo nel giorno indicato. prova=1: non scrive.
  app.post("/api/bridge/import-recuperi", auth, wrap(async (req, res) => {
    const prova = req.query.prova === "1"; const b = req.body || {};
    const uid = String(b.uid || ""); const righe = Array.isArray(b.righe) ? b.righe.slice(0, 1000) : [];
    if (!/^u\d+$/.test(uid) || !righe.length) return res.status(400).json({ error: "uid e righe obbligatori" });
    const fonte = String(b.fonte || "hubspot").slice(0, 30), tag = String(b.tag || "hs").replace(/[^a-z0-9]/gi, "").slice(0, 10) || "hs";
    const slug = n => String(n || "Generale").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "generale";
    const dom = w => String(w || "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
    const k9 = t => String(t || "").replace(/\D/g, "").slice(-9);
    const nn = t => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\b(s\.?r\.?l\.?s?|s\.?p\.?a\.?|s\.?n\.?c\.?|s\.?a\.?s\.?|spa|srl|snc|sas|unipersonale|societa|group|italia)\b/g, "").replace(/[^a-z0-9]/g, "");
    const now = new Date().toISOString();
    if (!prova) {
      const bk = "docs_backup_import_" + tag + "_" + now.slice(0, 10).replace(/-/g, "");
      await pool.query("CREATE TABLE IF NOT EXISTS " + bk + " AS SELECT * FROM docs WHERE false");
      await pool.query("INSERT INTO " + bk + " SELECT * FROM docs WHERE col IN ('contatti','aziende','assegna','stato','task') AND NOT deleted");
    }
    const out = [];
    for (const r of righe) {
      try {
        const all = await allContacts();
        const em = String(r.email || "").trim().toLowerCase(), cell = String(r.cell || "").trim(), fisso = String(r.tel || "").trim();
        const campagna = String(r.campagna || "Generale").slice(0, 60), camp = slug(campagna) + ":" + uid;
        // stesso contatto già in Ponte (email o cellulare), anche sotto un'altra azienda: si usa la sua azienda
        let hit = (em && all.find(x => String(x.em || "").toLowerCase() === em)) || (k9(cell).length === 9 && all.find(x => !x.fissoAz && k9(x.tel) === k9(cell))) || null;
        const d = dom(r.sito);
        let az = hit ? all.find(x => x.aid === hit.aid) : all.find(x => (String(x.az || "").trim().toLowerCase() === String(r.azienda || "").trim().toLowerCase()) || (d && dom(x.web) === d)) || (nn(r.azienda).length >= 4 ? all.find(x => nn(x.az) === nn(r.azienda)) : null);
        const nomeAz = az ? az.az : String(r.azienda || "").trim(); const web = az ? (az.web || r.sito) : r.sito;
        const o = { riga: r.riga, azienda: nomeAz, contatto: r.contatto || em, aziendaEsiste: !!az, contattoEsiste: !!hit, aid: az ? az.aid : null, cid: hit ? hit.id : null };
        if (o.aid) { const { rows: tk } = await pool.query("SELECT id,data->>'tipo' t,data->>'by' b FROM docs WHERE col='task' AND NOT deleted AND data->>'aid'=$1 AND COALESCE(data->>'fatto','false')<>'true'", [o.aid]); if (tk.length) o.taskAperti = tk.map(t => t.id + " (" + (t.t || "") + "," + t.b + ")").slice(0, 4); o.giaTask = tk.some(t => t.b === uid && (t.t === "noshow" || t.t === "richiama")); if (tk.length) o.taskAperti = tk.map(t => t.id + " (" + (t.t || "") + "," + t.b + ")").slice(0, 4); }
        if (prova) { out.push(o); continue; }
        const persona = { nome: hit ? [hit.n, hit.c].filter(Boolean).join(" ") : (r.contatto || ""), email: hit ? hit.em : em, tel: cell, ruolo: r.ruolo || "" };
        if (hit && !hit.n && !hit.c && !hit.em) persona.nome = r.contatto || "";
        const z = await ensureAzContatto({ nome: nomeAz, web, persona, uid, campagna, by: uid, fonte });
        if (!z) { o.errore = "azienda non creata"; out.push(o); continue; }
        o.aid = z.aid; o.cid = z.cid || (hit && hit.id) || null; o.nuovaAz = z.nuovaAz;
        // completa i campi vuoti del contatto
        if (o.cid) {
          const { rows: bl } = await pool.query("SELECT id,data FROM docs WHERE col='contatti' AND NOT deleted AND data->'items' @> $1::jsonb", [JSON.stringify([{ id: o.cid }])]);
          if (bl[0]) { const it = bl[0].data.items.find(x => x.id === o.cid); let ch = false;
            if (it && !it.tel && cell) { it.tel = cell; ch = true; } if (it && !it.em && em) { it.em = em; ch = true; }
            if (it && !it.n && !it.c && r.contatto) { const p = String(r.contatto).trim().split(/\s+/); it.n = p[0]; it.c = p.slice(1).join(" "); ch = true; }
            if (ch) { await putDoc("contatti", bl[0].id, Object.assign({}, bl[0].data, { items: bl[0].data.items })); o.completato = true; } }
        }
        // fisso dell'azienda se manca
        if (fisso && k9(fisso) !== k9(cell)) {
          const { rows: ar } = await pool.query("SELECT data FROM docs WHERE col='aziende' AND id=$1 AND NOT deleted", [z.aid]);
          const a = ar[0] ? ar[0].data : {}; if (!a.fisso) { await putDoc("aziende", z.aid, Object.assign({}, a, { fisso: fisso.slice(0, 40) })); o.fisso = true; }
        }
        // nota con lo storico (una sola volta)
        if (o.cid && r.nota) {
          const sid = o.cid + "@" + camp;
          const { rows: sr } = await pool.query("SELECT data FROM docs WHERE col='stato' AND id=$1 AND NOT deleted", [sid]);
          const prev = sr[0] ? sr[0].data : {}; const storico = (prev.storico || []).slice();
          if (!storico.some(e => e.imp && e.src === tag)) {
            storico.push({ at: now, by: uid, tipo: "nota", imp: true, src: tag, nota: String(r.nota).slice(0, 12000) });
            await putDoc("stato", sid, Object.assign({ cid: o.cid, aid: z.aid, camp, bucket: (parseInt(String(o.cid).replace(/\D/g, ""), 10) || 0) % 4, esito: "", tentativi: 0, ultimo: "", by: null, richiamo: "", noCamp: {}, soppresso: false }, prev, { storico }));
            o.nota = true;
          }
        }
        // task di richiamo per rifissare la demo
        if (r.giorno && /^\d{4}-\d{2}-\d{2}$/.test(r.giorno) && !o.giaTask) {
          const tid = tag + "rec_" + (o.cid || z.aid) + "_" + r.giorno.replace(/-/g, "");
          const { rows: ex } = await pool.query("SELECT 1 FROM docs WHERE col='task' AND id=$1", [tid]);
          if (!ex[0]) {
            const nomeC = r.contatto || em || "contatto";
            await putDoc("task", tid, { tipo: "richiama", testo: ("Rifissare la demo · " + nomeC + " · " + nomeAz).slice(0, 300), nota: String(r.nota || "").slice(0, 1000), giorno: r.giorno, ora: "", momento: "mattina", campagna: slug(campagna) === "generale" ? "" : campagna, fatto: false, by: uid, assegnatoDa: "import", creato: now, aid: z.aid, cid: o.cid, noAttio: true, import: true, src: tag });
            o.task = tid;
          }
        }
        out.push(o);
      } catch (e) { out.push({ riga: r.riga, azienda: r.azienda, errore: e.message }); }
    }
    const n = k => out.filter(x => x[k]).length;
    res.json({ prova, righe: out.length, aziendeEsistenti: n("aziendaEsiste"), contattiEsistenti: n("contattoEsiste"), nuoveAziende: n("nuovaAz"), note: n("nota"), task: n("task"), fissi: n("fisso"), taskGiaAperto: n("giaTask"), completati: n("completato"), errori: out.filter(x => x.errore), out });
  }));
  async function saveLink(kind, id, attioId) { if (!id || !attioId) return; await pool.query("INSERT INTO attio_links(kind,local_id,attio_id) VALUES($1,$2,$3) ON CONFLICT (kind,local_id) DO UPDATE SET attio_id=EXCLUDED.attio_id", [kind, id, attioId]); }

  async function companyRef(aid, byAid) {
    const c = byAid.get(aid); if (!c) return null;
    return { local_id: aid, attio_id: await link("company", aid), name: c.az || "Senza azienda", domain: domainOf(c.web) || null };
  }
  async function personRef(c) {
    if (!c || c.fissoAz) return null; // il "Contatto aziendale" (fisso) non diventa una persona su Attio
    return { local_id: c.id, attio_id: await link("person", c.id), first_name: c.n || "", last_name: c.c || "", email: c.em || null, phone: c.tel || null, job_title: c.t || null, linkedin: c.li || null };
  }

  // Traduce un lavoro della coda in azioni semplici per l'agente
  async function describe(job, byId, byAid) {
    const p = job.payload; const sdr = { name: (p.user && p.user.name) || "BDR", attio_email: (p.user && p.user.attio_email) || null };
    const base = { id: Number(job.id), kind: job.kind, created_at: job.created_at, sdr };
    if (job.kind === "contact_event") {
      const c = byId.get(p.cid); if (!c) return null;
      const ev = p.ev; const esito = ev.esito ? (LC[ev.esito] || ev.esito) : "";
      const title = ev.tipo === "chiamata" ? "📞 Chiamata BDR" + (esito ? " · " + esito : "") : ev.tipo === "soppresso" ? "🚫 Contatto soppresso dal BDR" : ev.tipo === "ripristino" ? "↩️ Contatto ripristinato" : "📝 Nota BDR";
      const content = ["BDR: " + sdr.name, "Quando: " + fmtRome(ev.at), "Contatto: " + ((c.n || "") + " " + (c.c || "")).trim() + (c.t ? " (" + c.t + ")" : ""),
        c.tel ? "Telefono: " + c.tel : null, ev.campagna ? "Campagna: " + ev.campagna : null, esito ? "Esito: " + esito : null, ev.richiamo ? "Richiamo: " + ev.richiamo : null,
        ev.nota ? "" : null, ev.nota || null, "", "Inviato da Ponte (CRM BDR)"].filter(x => x != null).join("\n");
      const out = Object.assign(base, { company: await companyRef(c.aid, byAid), person: await personRef(c), note: { parent: c.fissoAz ? "company" : "person", title: c.fissoAz ? title + " · Contatto aziendale (fisso)" : title, content, at: ev.at } });
      if (ev.esito === "ric" && ev.richiamo) out.task = { local_id: "ric_" + job.id, attio_id: await link("task", "ric_" + job.id), content: "Richiamare " + ((c.n || "") + " " + (c.c || "")).trim() + " · " + (c.az || "") + (ev.nota ? " · " + ev.nota.replace(/\s+/g, " ").slice(0, 300) : ""), deadline_at: romeToISO(ev.richiamo, "09:00"), assignee_email: sdr.attio_email, link_to: ["company", "person"] };
      return out;
    }
    if (job.kind === "company_event") {
      const ev = p.ev; const esito = ev.esito ? (LA[ev.esito] || ev.esito) + (ev.chiusura ? " · " + (LCH[ev.chiusura] || ev.chiusura) : "") : "";
      const title = ev.tipo === "chiamata" ? "📞 Chiamata al centralino" + (esito ? " · " + esito : "") : (esito ? "🏢 Feedback azienda · " + esito : "📝 Nota azienda");
      const content = ["BDR: " + sdr.name, "Quando: " + fmtRome(ev.at), esito ? "Esito azienda: " + esito : null, ev.nota ? "" : null, ev.nota || null, "", "Inviato da Ponte (CRM BDR)"].filter(x => x != null).join("\n");
      return Object.assign(base, { company: await companyRef(p.aid, byAid), person: null, note: { parent: "company", title, content, at: ev.at } });
    }
    if (job.kind === "task_create") {
      const t = p.task; const c = t.cid ? byId.get(t.cid) : null;
      const extra = [t.chi, t.tel ? "tel " + t.tel : "", t.em].filter(Boolean).join(" · ");
      const content = (t.campagna ? "[" + t.campagna + "] " : "") + t.testo + (t.ora || !t.momento ? "" : " (" + t.momento + ")") + (extra ? " · " + extra : "");
      return Object.assign(base, { company: t.aid ? await companyRef(t.aid, byAid) : (c ? await companyRef(c.aid, byAid) : null), person: await personRef(c),
        task: { local_id: p.tid, attio_id: await link("task", p.tid), content, deadline_at: romeToISO(t.giorno, t.ora || (t.momento === "pomeriggio" ? "14:00" : "09:00")), assignee_email: sdr.attio_email, done: !!t.fatto, link_to: c && !c.fissoAz ? ["company", "person"] : ["company"] } });
    }
    if (job.kind === "demo_esito") {
      const L = { confermata: "Confermata col cliente", fatta: "Demo fatta", noshow: "No show", riprogrammare: "Da riprogrammare", annullata: "Annullata dal cliente" };
      const ev = p.ev || {};
      const content = ["BDR: " + sdr.name, "Quando: " + fmtRome(ev.at), "Esito: " + (L[ev.esito] || ev.esito), p.demo && p.demo.meeting ? "Demo del: " + p.demo.meeting : null, "", ev.nota || "", "", "Inviato da Ponte (CRM BDR)"].filter(x => x != null).join("\n");
      return Object.assign(base, { company: null, person: null, note: { parent: "deal", deal_id: p.deal_id, title: "🎯 Esito demo da Ponte · " + (L[ev.esito] || ev.esito), content, at: ev.at } });
    }
    if (job.kind === "deal_note") return Object.assign(base, { company: null, person: null, note: { parent: "deal", deal_id: p.deal_id, title: p.title, content: p.content, at: p.at } });
    if (job.kind === "task_status") {
      const id = p.attio_id || await link("task", p.tid);
      return Object.assign(base, { status: { task_attio_id: id, done: !!p.done, local_id: p.tid } });
    }
    return null;
  }

  // Esito "Demo fissata" dato su Ponte al contatto (o, senza contatto, all'azienda) della demo, nei 21 giorni prima del deal
  async function notaDemoSdr(doc) {
    if (!doc.cid && !doc.aid) return null;
    const { rows } = doc.cid ? await pool.query("SELECT id,data FROM docs WHERE col='stato' AND NOT deleted AND id LIKE $1", [doc.cid + "@%"])
      : await pool.query("SELECT id,data FROM docs WHERE col='stato' AND NOT deleted AND data->>'aid'=$1", [doc.aid]);
    const lim = Date.parse(doc.creata || new Date().toISOString()); let best = null, bestId = null, bestCamp = "";
    for (const r of rows) for (const e of (r.data.storico || [])) {
      if (e.imp || !["demo", "app"].includes(e.esito) || !e.at) continue; const t = Date.parse(e.at);
      if (t > lim + 864e5 || t < lim - 21 * 864e5) continue;
      if (!best || e.at > best.at) { best = e; bestId = r.id; bestCamp = r.data.campagna; }
    }
    if (!best) return null;
    const cid = bestId.split("@")[0]; const contacts = await allContacts(); const c = contacts.find(x => x.id === cid) || {};
    const { rows: us } = await pool.query("SELECT name FROM users WHERE id=$1", [parseInt(String(best.by || "").replace(/\D/g, ""), 10) || 0]);
    const camp = best.campagna || bestCamp || ((bestId.split("@")[1] || "").split(":")[0]);
    const content = ["BDR: " + ((us[0] && us[0].name) || "BDR"), "Quando: " + fmtRome(best.at), "Contatto: " + ((c.n || "") + " " + (c.c || "")).trim() + (c.t ? " (" + c.t + ")" : ""), c.tel ? "Telefono: " + c.tel : null, camp && camp !== "generale" ? "Campagna: " + camp : null, "Esito: Demo fissata", best.nota ? "" : null, best.nota || null, "", "Inviato da Ponte (CRM BDR)"].filter(x => x != null).join("\n");
    return { title: "📞 Nota del BDR alla demo fissata · " + ((us[0] && us[0].name) || "BDR"), content, at: best.at, user: { name: (us[0] && us[0].name) || "BDR" } };
  }
  // ---------- OUTBOX: cosa mandare ad Attio ----------
  app.get("/api/bridge/outbox", auth, wrap(async (req, res) => {
    const limit = Math.min(200, parseInt(req.query.limit, 10) || 50);
    const { rows } = await pool.query("SELECT * FROM attio_queue WHERE status='pending' ORDER BY id LIMIT $1", [limit]);
    const contacts = await allContacts(); const byId = new Map(contacts.map(c => [c.id, c])); const byAid = new Map(); contacts.forEach(c => { if (!byAid.has(c.aid)) byAid.set(c.aid, c); });
    const items = []; const skip = [];
    for (const j of rows) { const d = await describe(j, byId, byAid); if (d) items.push(d); else skip.push(j.id); }
    if (skip.length) await pool.query("UPDATE attio_queue SET status='done',done_at=now(),last_error='saltato: dati mancanti' WHERE id = ANY($1)", [skip]);
    const { rows: c } = await pool.query("SELECT count(*)::int n FROM attio_queue WHERE status='pending'");
    // Demo prese dai BDR del CRM ma senza "sourced_by" in Attio: da scrivere sul deal
    const { rows: dd } = await pool.query("SELECT id,data FROM docs WHERE col='demo' AND NOT deleted AND data->>'sdrFrom'='crm' AND COALESCE(data->>'sourcedWritten','')=''");
    const { rows: us } = await pool.query("SELECT id,name,attio_email,username FROM users");
    const byUid = new Map(us.map(u => ["u" + u.id, u]));
    const deals = dd.map(r => { const u = byUid.get(r.data.sdr); return u ? { doc_id: r.id, deal_id: r.data.deal_id, sdr_name: u.name, sdr_email: u.attio_email || u.username } : null; }).filter(Boolean);
    await meta("bridge_seen", new Date().toISOString());
    res.json({ pending: c[0].n, items, deals });
  }));

  // ack: [{id, ok, error?, company_id?, person_id?, task_id?}]
  app.post("/api/bridge/ack", auth, wrap(async (req, res) => {
    const list = Array.isArray(req.body && req.body.results) ? req.body.results : [];
    let done = 0, failed = 0;
    for (const r of list) {
      const { rows } = await pool.query("SELECT * FROM attio_queue WHERE id=$1", [r.id]); const j = rows[0]; if (!j) continue;
      const p = j.payload;
      if (r.company_id) { const aid = p.aid || (p.task && p.task.aid) || (p.cid && (await allContacts()).find(c => c.id === p.cid)?.aid); if (aid) await saveLink("company", aid, r.company_id); }
      if (r.person_id && (p.cid || (p.task && p.task.cid))) await saveLink("person", p.cid || p.task.cid, r.person_id);
      if (r.task_id) await saveLink("task", j.kind === "task_create" ? p.tid : "ric_" + j.id, r.task_id);
      if (r.ok) { await pool.query("UPDATE attio_queue SET status='done',done_at=now(),last_error=NULL WHERE id=$1", [r.id]); done++; }
      else { const att = j.attempts + 1; await pool.query("UPDATE attio_queue SET attempts=$2,status=$3,last_error=$4 WHERE id=$1", [r.id, att, att >= 5 ? "failed" : "pending", String(r.error || "errore").slice(0, 1000)]); failed++; }
    }
    for (const id of (Array.isArray(req.body && req.body.deals_done) ? req.body.deals_done : [])) {
      await pool.query("UPDATE docs SET data=data||'{\"sourcedWritten\":\"1\"}'::jsonb, seq=nextval('docs_seq'), updated_at=now() WHERE col='demo' AND id=$1", [String(id)]);
    }
    await meta("bridge_out", new Date().toISOString());
    res.json({ ok: true, done, failed });
  }));

  // ---------- INBOX: demo e task da Attio ----------
  app.post("/api/bridge/inbox", auth, wrap(async (req, res) => {
    const b = req.body || {}; const demos = Array.isArray(b.demos) ? b.demos.slice(0, 1000) : []; const tasks = Array.isArray(b.tasks) ? b.tasks.slice(0, 1000) : [];
    const { rows: us } = await pool.query("SELECT id,name,username,attio_email,role FROM users WHERE active");
    const uidByEmail = new Map(); const uidByName = new Map();
    us.forEach(u => { uidByEmail.set(u.username.toLowerCase(), "u" + u.id); if (u.attio_email) uidByEmail.set(u.attio_email.toLowerCase(), "u" + u.id); uidByName.set(u.name.trim().toLowerCase(), "u" + u.id); });
    // stessa persona con un altro dominio (es. nome.cognome@advision.it su Attio, @positivegroup.com su Ponte): vale la parte prima di @ se è di una sola persona
    const uidByLocal = new Map(); us.forEach(u => [u.username, u.attio_email].filter(Boolean).forEach(e => { const l = String(e).toLowerCase().split("@")[0]; const was = uidByLocal.get(l); uidByLocal.set(l, was && was !== "u" + u.id ? "?" : "u" + u.id); }));
    const byLocal = e => { const v = uidByLocal.get(String(e).toLowerCase().split("@")[0]); return v && v !== "?" ? v : null; };
    const findUid = (email, name) => (email && (uidByEmail.get(String(email).toLowerCase()) || byLocal(email))) || (name && uidByName.get(String(name).trim().toLowerCase())) || null;
    const contacts = await allContacts();
    const aidByDomain = new Map(), aidByName = new Map(), cidByEmail = new Map();
    contacts.forEach(c => { const d = domainOf(c.web); if (d) aidByDomain.set(d, c.aid); if (c.az) aidByName.set(c.az.trim().toLowerCase(), c.aid); if (c.em) cidByEmail.set(c.em.toLowerCase(), c); });
    const { rows: links } = await pool.query("SELECT kind,local_id,attio_id FROM attio_links WHERE kind IN ('company','person','task')");
    const local = new Map(links.map(l => [l.kind + ":" + l.attio_id, l.local_id]));
    const matchCompany = x => (x && (local.get("company:" + x.company_id) || (x.company_domain && aidByDomain.get(String(x.company_domain).toLowerCase().replace(/^www\./, ""))) || (x.company_name && aidByName.get(String(x.company_name).trim().toLowerCase())))) || null;
    const matchPerson = x => { const lid = x && local.get("person:" + x.person_id); if (lid) return contacts.find(c => c.id === lid) || null; return (x && x.person_email && cidByEmail.get(String(x.person_email).toLowerCase())) || null; };

    // Chi ha preso la demo: campo "sourced_by" di Attio se c'è, altrimenti l'ultimo BDR che ha lavorato quell'azienda prima della prenotazione
    async function lastWorker(aid, cid, before) {
      const { rows } = await pool.query("SELECT data FROM docs WHERE col='stato' AND NOT deleted AND data->>'aid'=$1", [aid]);
      let best = null;
      for (const r of rows) for (const ev of (r.data.storico || [])) { if (!ev.by || (before && ev.at > before)) continue; const score = (r.data.cid === cid ? 1 : 0); if (!best || ev.at > best.at || (ev.at === best.at && score)) best = { at: ev.at, by: ev.by }; }
      return best ? best.by : null;
    }
    let nd = 0, nt = 0;
    const { rows: oldDemos } = await pool.query("SELECT id,data FROM docs WHERE col='demo' AND NOT deleted");
    const prevDemo = new Map(oldDemos.map(r => [r.id, r.data]));
    for (const d of demos) {
      if (!d.deal_id) continue;
      const id = "d_" + String(d.deal_id).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60);
      const aid = matchCompany(d); const pc = matchPerson(d);
      const prev = prevDemo.get(id) || {};
      if (prev.nascosta) continue; // tolta da Ponte (es. demo di prova): Attio non la rimette
      let sdr = findUid(d.sourced_by_email, d.sourced_by_name) || prev.sdr || null; let sdrFrom = sdr ? (prev.sdrFrom || "attio") : null;
      if (!sdr && aid) { sdr = await lastWorker(aid, pc && pc.id, d.created_at); if (sdr) sdrFrom = "crm"; }
      const doc = { deal_id: d.deal_id, nome: d.name || "", stage: d.stage || "", outcome: d.meeting_outcome || "", source: d.source || "", prodotti: d.products || [], creata: d.created_at || prev.creata || new Date().toISOString(),
        meeting: d.meeting_date || prev.meeting || "", ae: findUid(d.owner_email, d.owner_name), ae_nome: d.owner_name || "", sdr, sdrFrom, aid: aid || null, cid: pc ? pc.id : null, azienda: d.company_name || prev.azienda || "", dominio: String(d.company_domain || prev.dominio || "").slice(0, 120), company_id: d.company_id || prev.company_id || "", url: d.url || "", fonte: String(d.fonte || prev.fonte || "").slice(0, 40), aggiornata: new Date().toISOString() };
      // Informazioni e note arrivate da Calic / Attio (se il giro le manda; altrimenti restano quelle di prima)
      const str = (v, n) => String(v == null ? "" : v).slice(0, n);
      if (Array.isArray(d.notes)) doc.note = d.notes.filter(n => n && (n.title || n.content)).map(n => ({ title: str(n.title, 200), content: str(n.content, 3000), at: str(n.created_at, 40) })).sort((a, b) => (b.at || "").localeCompare(a.at || "")).slice(0, 15);
      else if (prev.note) doc.note = prev.note;
      const cont = { nome: str(d.person_name || (prev.contatto && prev.contatto.nome), 120), email: str(d.person_email || (prev.contatto && prev.contatto.email), 160), tel: str(d.person_phone || (prev.contatto && prev.contatto.tel), 40) };
      if (cont.nome || cont.email || cont.tel) doc.contatto = cont;
      if (d.meeting_at || prev.meetingAt) doc.meetingAt = str(d.meeting_at || prev.meetingAt, 40);
      // l'esito dato dal BDR su Ponte non si perde ai giri successivi
      for (const k of ["esitoSdr", "esitoSdrAt", "esitoSdrBy", "esitiSdr"]) if (prev[k] !== undefined) doc[k] = prev[k];
      // ultima nota di stato scritta da Calic (es. "Meeting cancelled", "No show", "Meeting rescheduled")
      // Stato della demo: attiva (in programma), fatta, saltata (no show), da riprogrammare, da verificare (data passata senza esito)
      const today = romeDay(new Date().toISOString());
      const calicLatest = (doc.note || []).find(n => /^calic\b/i.test(n.title || "") && /cancel|annull|no.?show|resched|riprogramm/i.test((n.title || "") + " " + (n.content || "")));
      const calicTxt = calicLatest ? calicLatest.title + " " + calicLatest.content : "";
      if (/no.?show/i.test(doc.outcome) || /no.?show/i.test(calicTxt)) doc.stato = "saltata";
      else if (!/held|svolt/i.test(doc.outcome) && /cancel|annull/i.test(calicTxt)) doc.stato = "annullata";
      else if (/resched|riprogramm/i.test(doc.outcome)) doc.stato = "riprogrammare";
      else if (/held|svolt/i.test(doc.outcome) || /demo done|discovery done|offer|contract|won/i.test(doc.stage)) doc.stato = "fatta";
      else if (/lost/i.test(doc.stage)) doc.stato = "persa";
      else if (doc.meeting && doc.meeting < today) doc.stato = "verificare";
      else doc.stato = "attiva";
      applicaDecisione(doc); // nota di Attio: annullata definitivamente -> niente task di recupero
      // storia degli stati e data in cui è cambiato l'ultimo (per il report: fatta il, annullata il, ecc.)
      const nowIso = new Date().toISOString();
      const storia = Array.isArray(prev.storia) ? prev.storia.slice() : [];
      if (prev.stato !== doc.stato) storia.push({ stato: doc.stato, at: nowIso, meeting: doc.meeting || "" });
      doc.storia = storia.slice(-20);
      doc.statoAt = prev.stato === doc.stato ? (prev.statoAt || doc.creata) : (prev.stato ? nowIso : doc.creata);
      doc.meetingPrec = prev.meeting && doc.meeting && prev.meeting !== doc.meeting ? prev.meeting : (prev.meetingPrec || "");
      // nota "Demo fissata" del BDR copiata anche sul deal (richiesta utente 2026-12-11), una volta sola
      if (prev.notaSdrDeal) doc.notaSdrDeal = prev.notaSdrDeal;
      else { try { const ns = await notaDemoSdr(doc); if (ns) { await pool.query("INSERT INTO attio_queue(kind,payload) VALUES('deal_note',$1)", [JSON.stringify(Object.assign({ deal_id: d.deal_id }, ns))]); doc.notaSdrDeal = ns.at; } } catch (e) { console.error("nota demo sdr", e.message); } }
      await putDoc("demo", id, doc); nd++;
      if (d.company_id && aid) await saveLink("company", aid, d.company_id);
      // No show o da riprogrammare: task di ripresa appuntamento (BDR della demo, o chi lo sostituisce)
      try { const r = await ensureRecupero(id, doc); if (r && r.creato) nt++; } catch (e) { console.error("recupero demo", e.message); }
    }
    const crmTaskIds = new Set(links.filter(l => l.kind === "task").map(l => l.attio_id)); const escl = await esclusi();
    for (const t of tasks) {
      if (!t.task_id || crmTaskIds.has(t.task_id)) continue; // nati dal CRM
      const sdr = (t.assignee_emails || []).map(e => findUid(e)).find(Boolean); if (!sdr) continue;
      if (escl.includes(sdr)) continue; // richiami e rifissaggi di questo BDR restano solo su Attio
      const tid = "attio_" + String(t.task_id).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60);
      const { rows: ex } = await pool.query("SELECT data FROM docs WHERE col='task' AND id=$1 AND NOT deleted", [tid]);
      const prev = ex[0] ? ex[0].data : null;
      const lk = (t.linked || [])[0] || {}; const aid = matchCompany(lk) || matchCompany((t.linked || []).find(x => x.company_id || x.company_name) || {}); const pc = matchPerson((t.linked || []).find(x => x.person_id || x.person_email) || {});
      const giorno = t.deadline_at ? romeDay(t.deadline_at) : romeDay(new Date().toISOString()); const ora = t.deadline_at ? romeTime(t.deadline_at) : "";
      const doc = Object.assign({}, prev || {}, { tipo: /no.?show/i.test(t.content || "") ? "noshow" : "ae", testo: String(t.content || "Task da Attio").slice(0, 300), giorno, ora: ora && ora !== "00:00" ? ora : "", momento: ora && ora >= "13:00" ? "pomeriggio" : "mattina", campagna: (prev && prev.campagna) || "",
        by: sdr, assegnatoDa: findUid(t.created_by_email, t.created_by_name) || (prev && prev.assegnatoDa) || null, aid: aid || (pc && pc.aid) || null, cid: pc ? pc.id : null, attio_id: t.task_id, noAttio: true, origine: "attio", url: t.url || "",
        att: (() => { const L = t.linked || []; const co = L.find(x => x.company_id || x.company_name) || {}; const pe = L.find(x => x.person_id || x.person_email) || {}; const s = (v, n) => String(v || "").slice(0, n || 160);
          return { company_name: s(co.company_name), company_domain: s(co.company_domain, 120), person_name: s(pe.person_name), person_email: s(pe.person_email, 120) }; })() });
      if (!prev) { doc.creato = t.created_at || new Date().toISOString(); doc.fatto = !!t.is_completed; }
      else if (t.is_completed && !prev.fatto) { doc.fatto = true; doc.fattoAt = new Date().toISOString(); }
      await putDoc("task", tid, doc); nt++;
      if (doc.tipo === "noshow" && !doc.aid && !doc.fatto) { try { await collegaNoShow(tid, doc); } catch (e) { console.error("collega no show", e.message); } }
    }
    await meta("bridge_in", new Date().toISOString());
    res.json({ ok: true, demos: nd, tasks: nt });
  }));

  // Per il giro dell'agente: email degli utenti del CRM (per filtrare i task di Attio) e ultimi giri
  // Diagnostica import (solo numeri, nessun dato personale): contatti con/senza azienda, aziende per assegnatario
  app.get("/api/bridge/diag", auth, wrap(async (req, res) => {
    const { rows: bl } = await pool.query("SELECT id,data FROM docs WHERE col='contatti' AND NOT deleted ORDER BY id");
    const items = []; bl.forEach(b => items.push(...(b.data.items || [])));
    const aidN = new Map(); let noAz = 0, noAid = 0; const azByAid = new Map();
    for (const c of items) { if (!c.az) noAz++; if (!c.aid) noAid++; aidN.set(c.aid, (aidN.get(c.aid) || 0) + 1); if (c.az && !azByAid.has(c.aid)) azByAid.set(c.aid, true); }
    // ?apollo=dominio: prova la chiave Apollo con la ricerca persone (non consuma crediti); restituisce solo conteggi
    if (req.query.apollo) {
      const r = await fetch((process.env.APOLLO_BASE || "https://api.apollo.io/api/v1") + "/mixed_people/api_search", { method: "POST", headers: { "Content-Type": "application/json", "Cache-Control": "no-cache", "x-api-key": process.env.APOLLO_API_KEY || "" }, body: JSON.stringify({ q_organization_domains_list: [String(req.query.apollo).slice(0, 100)], page: 1, per_page: 5 }) });
      const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch (e) {}
      return res.json({ apolloStatus: r.status, total: j.total_entries || (j.pagination && j.pagination.total_entries) || 0, people: (j.people || []).length, error: r.ok ? undefined : String(j.error || j.message || t).slice(0, 200) });
    }
    // ?ai=1: uso AI (solo conteggi e costi) di oggi e ultimi 7 giorni
    if (req.query.ai) {
      const D = "to_char(at AT TIME ZONE 'Europe/Rome','YYYY-MM-DD')";
      const oggi = romeDay(new Date().toISOString());
      const q = async (sql, a) => (await pool.query(sql, a)).rows;
      return res.json({
        giorni: await q(`SELECT ${D} d, funzione, COUNT(*)::int n, ROUND(SUM(costo)::numeric,3)::float costo, COUNT(*) FILTER (WHERE NOT ok)::int err FROM ai_uso WHERE at > now()-interval '8 days' GROUP BY 1,2 ORDER BY 1 DESC,2`),
        oggiUtenti: await q(`SELECT user_id, funzione, COUNT(*)::int n, ROUND(SUM(costo)::numeric,3)::float costo, ROUND(AVG(costo)::numeric,4)::float medio, ROUND(AVG(tok_in))::int tin, ROUND(AVG(tok_out))::int tout, MIN(to_char(at AT TIME ZONE 'Europe/Rome','HH24:MI')) primo, MAX(to_char(at AT TIME ZONE 'Europe/Rome','HH24:MI')) ultimo FROM ai_uso WHERE ${D}=$1 GROUP BY 1,2 ORDER BY 4 DESC`, [oggi]),
        oggiOre: await q(`SELECT to_char(at AT TIME ZONE 'Europe/Rome','HH24') h, COUNT(*)::int n, ROUND(SUM(costo)::numeric,3)::float costo FROM ai_uso WHERE ${D}=$1 GROUP BY 1 ORDER BY 1`, [oggi]),
        modelli: await q(`SELECT modello, COUNT(*)::int n, ROUND(AVG(costo)::numeric,4)::float medio FROM ai_uso WHERE at > now()-interval '8 days' GROUP BY 1`),
        prequalOggi: (await q(`SELECT COUNT(*)::int n, COUNT(*) FILTER (WHERE data->'prequal'->>'by' IS NOT NULL)::int conBy FROM docs WHERE col='aziende' AND NOT deleted AND COALESCE(data->'prequal'->>'at','') LIKE $1`, [oggi + "%"]))[0],
        prequalTot: (await q(`SELECT COUNT(*)::int n FROM docs WHERE col='aziende' AND NOT deleted AND data ? 'prequal'`))[0]
      });
    }
    // ?oggi=u5[&day=yyyy-mm-dd]: piano di Oggi dell'utente e sue attività del giorno (per capire cosa conta "fatte")
    if (req.query.oggi) {
      const u = String(req.query.oggi), day = String(req.query.day || romeDay(new Date().toISOString()));
      const { rows: og } = await pool.query("SELECT id,data FROM docs WHERE col='oggi' AND NOT deleted AND (id LIKE $1 OR data->>'uid'=$2)", [day + "%", u]);
      const lists = og.filter(r => r.data.uid === u || r.id === day + "_" + u).map(r => ({ id: r.id, day: r.data.day, aziende: (r.data.aziende || []).length, creata: r.data.creata, az: r.data.aziende }));
      const ev = [];
      const { rows: st } = await pool.query("SELECT col,id,data FROM docs WHERE col IN ('stato','aziende') AND NOT deleted AND data::text LIKE $1", ["%" + day + "%"]);
      for (const r of st) for (const e of (r.data.storico || [])) if (e.by === u && e.at && romeDay(e.at) === day) ev.push({ col: r.col, id: r.id, aid: r.data.aid || r.id.split("@")[0], tipo: e.tipo || "", esito: e.esito || "", at: e.at });
      const { rows: tk } = await pool.query("SELECT id,data->>'aid' aid,data->>'tipo' tipo,data->>'fattoAt' f,data->>'giorno' g FROM docs WHERE col='task' AND NOT deleted AND data->>'by'=$1 AND (data->>'giorno'=$2 OR COALESCE(data->>'fattoAt','') LIKE $3)", [u, day, day + "%"]);
      const inList = new Set(lists.flatMap(l => l.az || []));
      const aids = [...new Set(ev.map(e => e.aid))];
      if (req.query.aperti) {
        const evAid = new Map(); for (const e of ev) { const L = evAid.get(e.aid) || []; L.push(e.tipo + "/" + e.esito + "@" + e.at.slice(11, 16)); evAid.set(e.aid, L); }
        const { rows: op } = await pool.query("SELECT id,data FROM docs WHERE col='task' AND NOT deleted AND data->>'by'=$1 AND COALESCE(data->>'fatto','false')<>'true' AND COALESCE(data->>'giorno','')<=$2", [u, day]);
        return res.json({ day, aperti: op.length, conAttivitaOggi: op.filter(r => evAid.has(r.data.aid)).map(r => ({ id: r.id, tipo: r.data.tipo || (r.data.import ? "azienda" : ""), aid: r.data.aid, cid: r.data.cid, giorno: r.data.giorno, ora: r.data.ora, daIeri: r.data.daIeri, creato: r.data.creato, daNota: r.data.daNota, testo: String(r.data.testo || "").slice(0, 60), ev: evAid.get(r.data.aid) })) });
      }
      if (req.query.dett) {
        const today = og.find(r => r.id === day + "_" + u); const L = new Set(today ? today.data.aziende || [] : []);
        const { rows: as } = await pool.query("SELECT id,data->>'uid' uid FROM docs WHERE col='assegna' AND NOT deleted");
        const asg = new Map(); for (const r of as) { const aid = r.id.split("@")[0]; (asg.get(aid) || asg.set(aid, []).get(aid)).push(r.id.split("@").slice(1).join("@") + ":" + r.uid); }
        const per = {}; for (const e of ev) { const k = e.aid; const o = per[k] || (per[k] = { inLista: L.has(k), ids: {}, assegna: asg.get(k) || [] }); o.ids[e.col + "/" + e.id] = (o.ids[e.col + "/" + e.id] || 0) + 1; }
        return res.json({ day, per });
      }
      return res.json({ day, lists: lists.map(l => Object.assign({}, l, { az: undefined })), eventi: ev.length, aziendeConAttivita: aids.length, aziendeAttivitaFuoriLista: aids.filter(a => !inList.has(a)).length, perTipo: ev.reduce((m, e) => (m[e.tipo + "/" + e.esito] = (m[e.tipo + "/" + e.esito] || 0) + 1, m), {}), primaUltima: ev.map(e => e.at).sort().filter((x, i, a) => i === 0 || i === a.length - 1), task: { delGiorno: tk.filter(t => t.g === day).length, fattiOggi: tk.filter(t => (t.f || "").startsWith(day)).length, perTipo: tk.reduce((m, t) => (m[t.tipo || "?"] = (m[t.tipo || "?"] || 0) + 1, m), {}) } });
    }
    // ?telstat=1: contatti con/senza cellulare per assegnazione (BDR e campagna), e chiavi presenti sui contatti senza cellulare (nessun numero)
    if (req.query.telstat) {
      const { rows: as } = await pool.query("SELECT id,data FROM docs WHERE col='assegna' AND NOT deleted");
      const byAid = new Map(); for (const r of as) { const aid = r.id.split("@")[0]; const k = r.id.includes("@") ? r.id.split("@")[1] : "vecchio"; (byAid.get(aid) || byAid.set(aid, []).get(aid)).push(k); }
      const out = {}; const keysNoTel = {};
      for (const c of items) { if (c.fissoAz || c.test) continue; for (const k of (byAid.get(c.aid) || ["libere"])) { const o = out[k] || (out[k] = { contatti: 0, conCell: 0, fonte: {} }); o.contatti++; if (c.tel) o.conCell++; o.fonte[c.fonte || "?"] = (o.fonte[c.fonte || "?"] || 0) + 1; }
        if (!c.tel) for (const k of Object.keys(c)) keysNoTel[k] = (keysNoTel[k] || 0) + 1; }
      const q2 = String(req.query.telstat).toLowerCase(); const ex = q2.length > 2 ? items.filter(c => ((c.n || "") + " " + (c.c || "") + " " + (c.az || "")).toLowerCase().includes(q2)).slice(0, 5).map(c => ({ id: c.id, aid: c.aid, az: c.az, keys: Object.keys(c), tel: c.tel ? "…" + String(c.tel).slice(-3) : "", x: c.x ? Object.keys(c.x) : [], imp: c.imp || c.importato || null })) : [];
      return res.json({ perAssegnazione: out, chiaviSenzaCell: keysNoTel, esempi: ex });
    }
    // ?imp=1: task del file importato con BDR del task e BDR/campagne dell'azienda (per trovare task finiti al BDR sbagliato)
    if (req.query.imp) {
      const { rows: tk } = await pool.query("SELECT id,data FROM docs WHERE col='task' AND NOT deleted AND (id LIKE 'impric_%' OR id LIKE 'impaz_%')");
      const { rows: as } = await pool.query("SELECT id,data FROM docs WHERE col='assegna' AND NOT deleted");
      const { rows: st } = await pool.query("SELECT id FROM docs WHERE col='stato' AND NOT deleted");
      const byAid = new Map(); for (const r of as) { const aid = r.id.split("@")[0]; if (!byAid.has(aid)) byAid.set(aid, []); byAid.get(aid).push({ uid: r.data.uid, camp: r.data.campagna || r.id.split("@")[1] || "" }); }
      const out = tk.map(t => { const c = items.find(x => x.id === t.data.cid) || {}; const aid = t.data.aid || c.aid;
        return { id: t.id, by: t.data.by, da: t.data.assegnatoDa, fatto: !!t.data.fatto, aid, az: (items.find(x => x.aid === aid) || {}).az, ass: byAid.get(aid) || [], stati: st.map(r => r.id).filter(i => i === t.data.cid || i.startsWith(t.data.cid + "@")) }; });
      return res.json({ out });
    }
    // ?calllog=1: stato dell'app telefono per utente (solo conteggi e date, niente numeri)
    if (req.query.calllog) {
      const { rows: dv } = await pool.query("SELECT user_id,label,ver,android,perm,last_read,last_matched,created_at,last_seen,noperm_at FROM calllog_devices ORDER BY user_id");
      const { rows: ap } = await pool.query("SELECT user_id,ver,seen_at FROM calllog_app ORDER BY user_id");
      const { rows: cl } = await pool.query("SELECT user_id, COUNT(*)::int n, COUNT(*) FILTER (WHERE tipo=2)::int uscenti, COUNT(*) FILTER (WHERE tipo=2 AND dur>=2)::int risposte, MAX(to_timestamp(ts/1000.0)) ultima, MAX(at) ricevuta FROM calllog WHERE to_timestamp(ts/1000.0) > now() - interval '7 days' GROUP BY 1 ORDER BY 1");
      const { rows: cr } = await pool.query("SELECT user_id,at,tipo,ver,left(stack,200) s FROM calllog_crash ORDER BY at DESC LIMIT 5");
      let push = [], pc = [];
      try { push = (await pool.query("SELECT user_id,label,created_at,last_ok,left(endpoint,40) ep FROM push_subs ORDER BY user_id")).rows; pc = (await pool.query("SELECT user_id,at,data->>'tel' IS NOT NULL ok FROM phone_calls ORDER BY at DESC LIMIT 10")).rows; } catch (e) {}
      return res.json({ devices: dv, app: ap, ultimi7gg: cl, errori: cr, push, ultimeChiamatePc: pc });
    }
    // ?coda=1: invii ad Attio degli ultimi giorni per tipo e stato, e gli esiti "Demo fissata" dei contatti con il loro invio
    if (req.query.coda) {
      const gg = Math.min(60, parseInt(req.query.coda, 10) || 7);
      const { rows: k } = await pool.query("SELECT kind,status,count(*)::int n FROM attio_queue WHERE created_at > now() - ($1 || ' days')::interval GROUP BY 1,2 ORDER BY 1,2", [String(gg)]);
      const { rows: dm } = await pool.query("SELECT id,status,last_error,created_at,done_at,payload->>'cid' cid,payload->'ev'->>'esito' esito,payload->'ev'->>'tipo' tipo,length(COALESCE(payload->'ev'->>'nota','')) nota_len,payload->'user'->>'name' sdr FROM attio_queue WHERE kind='contact_event' AND payload->'ev'->>'esito' IN ('demo','app') AND created_at > now() - ($1 || ' days')::interval ORDER BY id DESC LIMIT 50", [String(gg)]);
      for (const r of dm) { r.person = await link("person", r.cid); }
      const { rows: ev } = await pool.query("SELECT id,data FROM docs WHERE col='stato' AND NOT deleted AND data->'storico' @> '[{\"esito\":\"demo\"}]'::jsonb");
      const ponte = []; for (const r of ev) for (const e of (r.data.storico || [])) if (e.esito === "demo" && e.at && Date.now() - Date.parse(e.at) < gg * 864e5) ponte.push({ id: r.id, at: e.at, by: e.by, imp: !!e.imp, nota_len: (e.nota || "").length });
      return res.json({ perTipo: k, demoInviate: dm, demoInPonte: ponte.sort((a, b) => b.at.localeCompare(a.at)) });
    }
    // ?cerca=email1,email2: contatto, azienda, demo, task e ultimo stato per ogni email
    if (req.query.cerca) {
      const ems = String(req.query.cerca).toLowerCase().split(",").map(x => x.trim()).filter(Boolean).slice(0, 30); const out = {};
      for (const em of ems) {
        const { rows: c } = await pool.query("SELECT it->>'id' id, it->>'aid' aid, it->>'az' az, it->>'n' n, it->>'c' c FROM docs, jsonb_array_elements(COALESCE(data->'items','[]'::jsonb)) it WHERE col='contatti' AND NOT deleted AND lower(it->>'em')=$1", [em]);
        const dom = em.split("@")[1] || "";
        const { rows: dm } = await pool.query("SELECT id, data->>'azienda' az, data->>'stato' st, data->>'meeting' m, data->>'meetingAt' mat, data->>'sdr' sdr, data->>'ae' ae, data->>'ae_nome' aen, data->>'person_email' pe, data->>'dominio' dom FROM docs WHERE col='demo' AND NOT deleted AND (lower(data->>'person_email')=$1 OR lower(COALESCE(data->>'dominio',''))=$2 OR data->>'aid' = ANY($3))", [em, dom, c.map(x => x.aid)]);
        const { rows: tk } = await pool.query("SELECT id, data->>'by' by, data->>'fatto' f, data->>'giorno' g, data->>'ora' o, data->>'testo' t FROM docs WHERE col='task' AND NOT deleted AND (data->>'cid' = ANY($1) OR data->>'aid' = ANY($2)) AND (COALESCE(data->>'fatto','false')<>'true' OR data->>'giorno' >= '2026-12-20') ORDER BY data->>'giorno'", [c.map(x => x.id), c.map(x => x.aid)]);
        const { rows: st } = await pool.query("SELECT id, data->>'esito' e, data->>'richiamo' r, jsonb_array_length(COALESCE(data->'storico','[]'::jsonb)) n, (data->'storico'->-1)->>'nota' ult, (data->'storico'->-1)->>'at' ultAt FROM docs WHERE col='stato' AND NOT deleted AND split_part(id,'@',1) = ANY($1)", [c.map(x => x.id)]);
        const { rows: as } = await pool.query("SELECT id FROM docs WHERE col='assegna' AND NOT deleted AND split_part(id,'@',1) = ANY($1)", [c.map(x => x.aid)]);
        out[em] = { contatti: c, assegna: as.map(r => r.id), stato: st, demo: dm, task: tk };
      }
      return res.json(out);
    }
    // ?viste=1: lavoro rimasto in viste campagna:BDR che il BDR non vede più
    // A = stesso BDR, azienda ancora sua ma su un'altra campagna (caso Marmi); B = azienda passata ad altri BDR (il nuovo non vede quel lavoro)
    if (req.query.viste) {
      const { rows: as } = await pool.query("SELECT id FROM docs WHERE col='assegna' AND NOT deleted");
      const ass = new Set(as.map(r => r.id)); const per = new Map();
      for (const id of ass) { const [aid, slot] = id.split("@"); if (!slot) continue; (per.get(aid) || per.set(aid, []).get(aid)).push(slot); }
      const { rows: w } = await pool.query("SELECT col, id, data->>'aid' aid, data->'storico' st FROM docs WHERE col IN ('aziende','stato') AND NOT deleted AND id LIKE '%@%:%' AND jsonb_array_length(COALESCE(data->'storico','[]'::jsonb)) > 0");
      const A = {}, Bm = {};
      for (const r of w) { const slot = r.id.split("@")[1]; const [cs, uid] = slot.split(":"); const aid = r.col === "aziende" ? r.id.split("@")[0] : r.aid; if (!aid || !uid) continue;
        if (ass.has(aid + "@" + slot)) continue; const mie = (per.get(aid) || []).filter(x => x.endsWith(":" + uid)); const ev = (r.st || []).filter(e => e.by === uid).length; if (!ev) continue;
        if (mie.length) { const k = aid + "|" + slot + "→" + mie.join(","); A[k] = (A[k] || 0) + ev; }
        else { const ora = (per.get(aid) || []).filter(x => x.split(":")[0] === cs).map(x => x.split(":")[1]); const k = uid + "→" + (ora.join("+") || "nessuno") + " · " + cs; (Bm[k] = Bm[k] || new Set()).add(aid); } }
      const Bo = {}; for (const k of Object.keys(Bm)) Bo[k] = Bm[k].size;
      return res.json({ A, B: Bo });
    }
    // ?senzacamp=1: aziende senza nessuna campagna vera (solo "Generale" o nessuna assegnazione)
    if (req.query.senzacamp) {
      const { rows: bl } = await pool.query("SELECT DISTINCT it->>'aid' aid FROM docs, jsonb_array_elements(COALESCE(data->'items','[]'::jsonb)) it WHERE col='contatti' AND NOT deleted AND COALESCE(it->>'aid','')<>'' AND COALESCE(it->>'test','')<>'true'");
      const { rows: as } = await pool.query("SELECT id, data->>'uid' uid FROM docs WHERE col='assegna' AND NOT deleted");
      const camps = new Map(); for (const r of as) { const aid = r.id.split("@")[0]; const cs = (r.id.split("@")[1] || "generale").split(":")[0] || "generale"; (camps.get(aid) || camps.set(aid, []).get(aid)).push({ cs, uid: r.uid }); }
      const { rows: cfg } = await pool.query("SELECT data FROM docs WHERE col='config' AND id='campagne' AND NOT deleted");
      const out = { aziende: bl.length, senzaCampagna: 0, soloGenerale: 0, maiAssegnate: 0, perUtenteGenerale: {}, esempi: [] };
      for (const { aid } of bl) { const L = camps.get(aid) || []; if (L.some(x => x.cs !== "generale")) continue; out.senzaCampagna++;
        if (L.length) { out.soloGenerale++; for (const x of L) out.perUtenteGenerale[x.uid || "libera"] = (out.perUtenteGenerale[x.uid || "libera"] || 0) + 1; } else out.maiAssegnate++;
        out.esempi.push(aid); }
      if (req.query.dett) { const set = new Set(out.esempi);
        const { rows: it } = await pool.query("SELECT DISTINCT ON (it->>'aid') it->>'aid' aid, it->>'az' az, it->>'fonte' fonte, it->>'da' da, it->>'creato' creato, it->>'imp' imp, it->>'lista' lista, it->>'file' file, it->>'set' sett, id blk FROM docs, jsonb_array_elements(COALESCE(data->'items','[]'::jsonb)) it WHERE col='contatti' AND NOT deleted AND it->>'aid' = ANY($1)", [[...set]]);
        const asd = new Map(as.filter(r => set.has(r.id.split("@")[0])).map(r => [r.id.split("@")[0], r]));
        const { rows: ad } = await pool.query("SELECT id, data FROM docs WHERE col='assegna' AND NOT deleted AND split_part(id,'@',1) = ANY($1)", [[...set]]);
        const { rows: dm } = await pool.query("SELECT data->>'aid' aid, data->>'azienda' az, data->>'stato' st FROM docs WHERE col='demo' AND NOT deleted AND data->>'aid' = ANY($1)", [[...set]]);
        const { rows: tk } = await pool.query("SELECT data->>'aid' aid, id FROM docs WHERE col='task' AND NOT deleted AND data->>'aid' = ANY($1)", [[...set]]);
        out.dett = it.map(r => ({ ...r, assegna: ad.filter(x => x.id.startsWith(r.aid + "@") || x.id === r.aid).map(x => ({ id: x.id, by: x.data.by, at: x.data.at, uid: x.data.uid })), demo: dm.filter(x => x.aid === r.aid).map(x => x.st), task: tk.filter(x => x.aid === r.aid).map(x => x.id.slice(0, 22)) }));
      }
      out.campagne = cfg[0] ? cfg[0].data : null;
      return res.json(out);
    }
    // ?residue=1: per BDR e campagna, aziende assegnate, già lavorate (almeno un evento) e residue (mai lavorate in quella vista)
    if (req.query.residue) {
      const { rows: as } = await pool.query("SELECT id, data->>'uid' uid, data->>'campagna' camp FROM docs WHERE col='assegna' AND NOT deleted AND COALESCE(data->>'uid','')<>''");
      const { rows: az } = await pool.query("SELECT id, jsonb_array_length(COALESCE(data->'storico','[]'::jsonb)) n, data->>'esito' e FROM docs WHERE col='aziende' AND NOT deleted AND id LIKE '%@%'");
      const azN = new Map(az.map(r => [r.id, r]));
      const { rows: st } = await pool.query("SELECT data->>'aid' aid, split_part(id,'@',2) slot FROM docs WHERE col='stato' AND NOT deleted AND jsonb_array_length(COALESCE(data->'storico','[]'::jsonb)) > 0");
      const lav = new Set(st.map(r => r.aid + "@" + r.slot));
      const out = {};
      for (const r of as) {
        const aid = r.id.split("@")[0], slot = r.id.split("@")[1] || ""; const k = r.uid + " · " + (r.camp || slot.split(":")[0]);
        const o = out[k] || (out[k] = { assegnate: 0, lavorate: 0, residue: 0, chiuse: 0 }); o.assegnate++;
        const a2 = azN.get(aid + "@" + slot); const fatta = (a2 && a2.n > 0) || lav.has(aid + "@" + slot);
        if (a2 && ["chiusa", "no", "nt"].includes(a2.e)) o.chiuse++;
        if (fatta) o.lavorate++; else o.residue++;
      }
      return res.json(out);
    }
    // ?demos=1: tutte le demo con chi le ha prese e da dove viene l'attribuzione
    if (req.query.demos) {
      const { rows } = await pool.query("SELECT id,data FROM docs WHERE col='demo' AND NOT deleted ORDER BY data->>'creata' DESC");
      return res.json(rows.map(r => ({ id: r.id, deal: r.data.deal_id, az: r.data.azienda || r.data.nome, creata: r.data.creata, meeting: r.data.meeting, stato: r.data.stato, sdr: r.data.sdr, sdrFrom: r.data.sdrFrom, srcName: r.data.sourcedName || null, ae: r.data.ae, fonte: r.data.fonte || null, source: r.data.source, nNote: (r.data.note || []).length, definitiva: !!r.data.definitiva, dec: STATI_REC.includes(r.data.stato) || r.data.definitiva ? decisioneNota(r.data) : undefined, noteTit: STATI_REC.includes(r.data.stato) ? (r.data.note || []).map(n => (n.title || "").slice(0, 80)) : undefined })));
    }
    // ?task=testo: task (e demo) che contengono quel testo
    const qt = String(req.query.task || "").trim().toLowerCase();
    if (qt.length >= 3) {
      const { rows: tk } = await pool.query("SELECT id,data FROM docs WHERE col='task' AND NOT deleted AND lower(data->>'testo') LIKE $1 LIMIT 20", ["%" + qt + "%"]);
      const { rows: dm } = await pool.query("SELECT id,data FROM docs WHERE col='demo' AND NOT deleted AND (lower(data->>'nome') LIKE $1 OR lower(data->>'azienda') LIKE $1) LIMIT 5", ["%" + qt + "%"]);
      return res.json({ task: tk.map(r => ({ id: r.id, by: r.data.by, fatto: !!r.data.fatto, giorno: r.data.giorno, ora: r.data.ora, testo: r.data.testo, tipo: r.data.tipo, aid: r.data.aid })), demo: dm.map(r => ({ id: r.id, nome: r.data.nome, stato: r.data.stato, sdr: r.data.sdr, meeting: r.data.meeting, aid: r.data.aid })) });
    }
    // ?az=nome azienda: assegnazione, piani Oggi e task di quell'azienda
    const qa = String(req.query.az || "").trim().toLowerCase();
    if (qa.length >= 3) {
      const aids = [...new Set(items.filter(c => c.aid === qa || String(c.az || "").toLowerCase().includes(qa)).map(c => c.aid))].slice(0, 5);
      const out = [];
      for (const aid of aids) {
        const { rows: as } = await pool.query("SELECT id,data FROM docs WHERE col='assegna' AND (id=$1 OR id LIKE $2) AND NOT deleted", [aid, aid + "@%"]);
        const { rows: og } = await pool.query("SELECT id FROM docs WHERE col='oggi' AND NOT deleted AND data->'aziende' ? $1", [aid]);
        const cids = items.filter(c => c.aid === aid).map(c => c.id);
        const { rows: tk } = await pool.query("SELECT id,data->>'by' by_,data->>'assegnatoDa' da,data->>'fatto' fatto,data->>'giorno' giorno,data->>'testo' testo FROM docs WHERE col='task' AND NOT deleted AND (data->>'aid'=$1 OR data->>'cid' = ANY($2))", [aid, cids]);
        out.push({ aid, nome: (items.find(c => c.aid === aid) || {}).az, contatti: cids.length, assegna: as[0] ? as[0].data : null, campagne: as.map(r => ({ id: r.id, uid: r.data.uid, campagna: r.data.campagna || "" })), oggi: og.map(r => r.id), task: tk });
      }
      return res.json({ az: qa, out });
    }
    // ?q=cognome: stato e task di quei contatti (per verifiche sui task)
    const q = String(req.query.q || "").trim().toLowerCase();
    if (q.length >= 3) {
      const hit = items.filter(c => ((c.n || "") + " " + (c.c || "")).toLowerCase().includes(q)).slice(0, 5);
      const out = [];
      for (const c of hit) {
        const { rows: st } = await pool.query("SELECT id,data FROM docs WHERE col='stato' AND (id=$1 OR id LIKE $2) AND NOT deleted ORDER BY data->>'ultimo' DESC NULLS LAST", [c.id, c.id + "@%"]);
        const { rows: tk } = await pool.query("SELECT id,deleted,data FROM docs WHERE col='task' AND (data->>'cid'=$1 OR id LIKE $2 OR (data->>'aid'=$3 AND COALESCE(data->>'cid','')=''))", [c.id, "%" + c.id + "%", c.aid]);
        const s0 = st[0] ? st[0].data : {};
        out.push({ cid: c.id, aid: c.aid, esito: s0.esito, richiamo: s0.richiamo, storico: (s0.storico || []).map(e => ({ at: e.at, by: e.by, tipo: e.tipo, esito: e.esito, richiamo: e.richiamo, imp: e.imp })),
          task: tk.map(t => ({ id: t.id, del: t.deleted, giorno: t.data.giorno, ora: t.data.ora, fatto: t.data.fatto, by: t.data.by, da: t.data.assegnatoDa, tipo: t.data.tipo, creato: t.data.creato || t.data.at })) });
      }
      return res.json({ q, out });
    }
    const big = [...aidN].filter(([, n]) => n > 30).map(([aid, n]) => ({ aid, n, haAzienda: azByAid.has(aid) }));
    const { rows: as } = await pool.query("SELECT data->>'uid' uid, count(*)::int n FROM docs WHERE col='assegna' AND NOT deleted GROUP BY 1");
    const { rows: tk } = await pool.query("SELECT data->>'by' uid, count(*)::int n FROM docs WHERE col='task' AND NOT deleted AND COALESCE(data->>'fatto','false')<>'true' GROUP BY 1");
    const { rows: st } = await pool.query("SELECT count(*)::int n FROM docs WHERE col='stato' AND NOT deleted");
    const { rows: tp } = await pool.query("SELECT split_part(id,'_',1) pre, data->>'by' uid, (data->>'fatto') fatto, (data->>'cid' IS NOT NULL) concid, count(*)::int n FROM docs WHERE col='task' AND NOT deleted GROUP BY 1,2,3,4 ORDER BY 1");
    const { rows: ac } = await pool.query("SELECT count(*)::int n FROM docs WHERE col='assegna' AND NOT deleted");
    const { rows: sh } = await pool.query("SELECT count(*) FILTER (WHERE e->>'esito'='ric')::int ric, count(*) FILTER (WHERE e->>'richiamo' IS NOT NULL)::int conData, count(*) FILTER (WHERE COALESCE(e->>'azione','')<>'')::int conAzione, count(*)::int tot FROM docs, jsonb_array_elements(data->'storico') e WHERE col='stato' AND NOT deleted AND (e->>'imp')='true'");
    const { rows: cd } = await pool.query("SELECT user_id, created_at, last_seen FROM calllog_devices ORDER BY id").catch(() => ({ rows: [] }));
    const { rows: cl } = await pool.query("SELECT count(*)::int n FROM calllog").catch(() => ({ rows: [{ n: null }] }));
    const { rows: ea } = await pool.query("SELECT COALESCE(data->>'esito','') e, COALESCE(data->>'chiusura','') ch, count(*)::int n FROM docs WHERE col='aziende' AND NOT deleted GROUP BY 1,2 ORDER BY 3 DESC");
    const { rows: gen } = await pool.query("SELECT id, data->>'uid' uid, data->>'at' quando, data->>'by' by_ FROM docs WHERE col='assegna' AND NOT deleted AND id LIKE '%@generale'");
    const generale = gen.map(r => Object.assign(r, { nome: (items.find(c => c.aid === r.id.split("@")[0]) || {}).az }));
    const { rows: pc } = await pool.query("SELECT col, COALESCE(NULLIF(split_part(id,'@',2),''),'(vecchio formato)') camp, count(*)::int n FROM docs WHERE col IN ('assegna','stato','aziende') AND NOT deleted GROUP BY 1,2 ORDER BY 1,2");
    const appErrori = (await pool.query("SELECT at,user_id,tipo,ver,model,android,left(stack,1500) stack FROM calllog_crash ORDER BY id DESC LIMIT 5").catch(() => ({ rows: [] }))).rows;
    const accenti = ((await pool.query("SELECT value FROM meta WHERE key='fix_accenti_20261204'")).rows[0] || {}).value || null;
    const { rows: fx } = await pool.query("SELECT count(*)::int AS n, count(*) FILTER (WHERE id LIKE '%@%')::int AS camp FROM docs WHERE col='aziende' AND NOT deleted AND COALESCE(data->>'fisso','')<>''");
    const { rows: fe } = await pool.query("SELECT value FROM meta WHERE key='fisso_sync'");
    const { rows: dpr } = await pool.query("SELECT count(*)::int AS n, count(*) FILTER (WHERE jsonb_array_length(COALESCE(data->'prodotti','[]'::jsonb))>0)::int AS conp FROM docs WHERE col='demo' AND NOT deleted");
    const demoProdotti = { demo: dpr[0].n, conProdotti: dpr[0].conp };
    const fissi = { aziendeConFisso: fx[0].n, diCuiPerCampagna: fx[0].camp, contattiAziendali: items.filter(c => c.fissoAz).length, ultimo: fe[0] ? fe[0].value : null };
    res.json({ fissi, demoProdotti, generale, accenti, perCampagna: pc, appErrori, apolloKey: !!process.env.APOLLO_API_KEY, esitiAziende: ea, appTelefoni: cd, appChiamate: cl[0].n, blocchi: bl.length, contatti: items.length, senzaAzienda: noAz, senzaAid: noAid, aziende: aidN.size, aziendeGrandi: big, assegnate: as, assegnaDocs: ac[0].n, taskAperti: tk, taskPerTipo: tp, storicoImport: sh[0], stati: st[0].n });
  }));
  // Sposta un'azienda da (campagna, BDR) a (campagna, BDR): assegnazione, stato dei contatti e dell'azienda, task aperti. ?prova=1 non scrive.
  app.post("/api/bridge/sposta", auth, wrap(async (req, res) => {
    const b = req.body || {}, aid = String(b.aid || ""), slug = n => String(n || "Generale").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "generale";
    if (!/^a\d{4,}$/.test(aid) || !/^u\d+$/.test(b.daUid || "") || !/^u\d+$/.test(b.aUid || "")) return res.status(400).json({ error: "parametri" });
    const da = slug(b.daCamp) + ":" + b.daUid, a = slug(b.aCamp) + ":" + b.aUid, prova = !!req.query.prova, log = [];
    const { rows: bl } = await pool.query("SELECT data FROM docs WHERE col='contatti' AND NOT deleted"); const cids = []; bl.forEach(x => (x.data.items || []).forEach(c => { if (c.aid === aid) cids.push(c.id); }));
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const delDoc = (col, id) => client.query("UPDATE docs SET deleted=true, data='{}'::jsonb, seq=nextval('docs_seq'), updated_at=now() WHERE col=$1 AND id=$2 AND NOT deleted", [col, id]);
      const get = async (col, id) => (await client.query("SELECT data FROM docs WHERE col=$1 AND id=$2 AND NOT deleted", [col, id])).rows[0];
      const backup = {};
      const as = await get("assegna", aid + "@" + da);
      if (!as) throw Object.assign(new Error("Assegnazione " + aid + "@" + da + " non trovata"), { status: 404 });
      backup["assegna/" + aid + "@" + da] = as.data;
      log.push("assegna " + aid + "@" + da + " -> " + aid + "@" + a);
      if (!prova) { await putDoc("assegna", aid + "@" + a, Object.assign({}, as.data, { uid: b.aUid, camp: a, campagna: b.aCamp, at: new Date().toISOString(), by: "fix" }), client); await delDoc("assegna", aid + "@" + da); }
      for (const [col, id] of [["aziende", aid], ...cids.map(c => ["stato", c])]) {
        const d = await get(col, id + "@" + da); if (!d) continue; backup[col + "/" + id + "@" + da] = d.data;
        if (await get(col, id + "@" + a)) { log.push("SALTATO " + col + " " + id + "@" + a + " esiste già"); continue; }
        log.push(col + " " + id + "@" + da + " -> @" + a);
        if (!prova) { await putDoc(col, id + "@" + a, Object.assign({}, d.data, d.data.camp != null ? { camp: a } : {}, d.data.uid != null ? { uid: b.aUid } : {}), client); await delDoc(col, id + "@" + da); }
      }
      const { rows: tk } = await client.query("SELECT id,data FROM docs WHERE col='task' AND NOT deleted AND data->>'by'=$1 AND (data->>'aid'=$2 OR data->>'cid' = ANY($3))", [b.daUid, aid, cids]);
      for (const t of tk) { if (t.data.fatto) continue; backup["task/" + t.id] = t.data; log.push("task " + t.id + " " + b.daUid + " -> " + b.aUid);
        if (!prova) await putDoc("task", t.id, Object.assign({}, t.data, { by: b.aUid, campagna: b.aCamp }), client); }
      if (!prova) await client.query("INSERT INTO meta(key,value) VALUES($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2", ["fix_sposta_" + aid + "_" + Date.now(), JSON.stringify(backup)]);
      await client.query(prova ? "ROLLBACK" : "COMMIT");
    } catch (e) { await client.query("ROLLBACK").catch(() => {}); return res.status(e.status || 500).json({ error: e.message, log }); } finally { client.release(); }
    res.json({ ok: true, prova, cids, log });
  }));
  // Aggiorna giorno/ora/testo/nota di un task esistente (es. no show da rifissare da una certa data). Il valore precedente resta in "prima".
  // Correzione di chi ha preso la demo: [{id, sdr:"u7", from:"attio"}] (?prova=1 a secco). Tiene il valore di prima in sdrPrima.
  app.post("/api/bridge/demo-sdr", auth, wrap(async (req, res) => {
    const list = Array.isArray((req.body || {}).demos) ? req.body.demos.slice(0, 100) : []; const prova = req.query.prova === "1"; const out = [];
    const { rows: us } = await pool.query("SELECT id FROM users WHERE active");
    const ok = new Set(us.map(u => "u" + u.id));
    for (const x of list) {
      const { rows } = await pool.query("SELECT data FROM docs WHERE col='demo' AND id=$1 AND NOT deleted", [String(x.id || "")]);
      if (!rows[0]) { out.push({ id: x.id, errore: "demo non trovata" }); continue; }
      const sdr = x.sdr === undefined ? (rows[0].data.sdr || null) : (x.sdr && ok.has(x.sdr) ? x.sdr : null); if (x.sdr && !sdr) { out.push({ id: x.id, errore: "utente non valido" }); continue; }
      const d = rows[0].data; out.push({ id: x.id, prima: d.sdr || null, dopo: sdr });
      const ch = {}; if (x.sdr !== undefined && d.sdr !== sdr) Object.assign(ch, { sdr, sdrFrom: sdr ? (x.from || "attio") : null, sdrPrima: d.sdr || null, sdrFix: new Date().toISOString() });
      if (x.stato && x.stato !== d.stato) Object.assign(ch, { stato: x.stato, outcome: x.outcome || d.outcome, statoPrima: d.stato, statoAt: new Date().toISOString(), storia: (d.storia || []).concat([{ stato: x.stato, at: new Date().toISOString(), meeting: d.meeting || "" }]) });
      if (x.definitiva) Object.assign(ch, { definitiva: true, motivoDef: String(x.motivo || "annullata definitivamente (nota Attio)").slice(0, 300), motivoDefAt: new Date().toISOString() });
      out[out.length - 1].stato = x.stato || d.stato;
      if (!prova && Object.keys(ch).length) await putDoc("demo", x.id, Object.assign({}, d, ch), null);
    }
    res.json({ prova, out });
  }));
  // Toglie da Ponte demo di prova: {ids:[...], motivo} (?prova=1 a secco). Il doc resta con nascosta:true (reversibile con {ids, mostra:true}),
  // così il giro da Attio non la ricrea. Su Attio non si tocca niente.
  app.post("/api/bridge/demo-nascondi", auth, wrap(async (req, res) => {
    const b = req.body || {}; const ids = Array.isArray(b.ids) ? b.ids.slice(0, 50).map(String) : []; const prova = req.query.prova === "1"; const out = [];
    for (const id of ids) {
      const { rows } = await pool.query("SELECT data FROM docs WHERE col='demo' AND id=$1 AND NOT deleted", [id]);
      if (!rows[0]) { out.push({ id, errore: "demo non trovata" }); continue; }
      const d = rows[0].data; out.push({ id, azienda: d.azienda || d.nome, creata: d.creata, stato: d.stato, prima: !!d.nascosta, dopo: !b.mostra });
      if (!prova) await putDoc("demo", id, Object.assign({}, d, b.mostra ? { nascosta: false } : { nascosta: true, nascostaAt: new Date().toISOString(), nascostaMotivo: String(b.motivo || "").slice(0, 200) }), null);
    }
    res.json({ prova, out });
  }));
  app.post("/api/bridge/task", auth, wrap(async (req, res) => {
    const b = req.body || {}; const id = String(b.id || "");
    const { rows } = await pool.query("SELECT data FROM docs WHERE col='task' AND id=$1 AND NOT deleted", [id]);
    if (!rows[0]) return res.status(404).json({ error: "task non trovato" });
    const t = rows[0].data; const prima = { giorno: t.giorno, ora: t.ora, testo: t.testo, momento: t.momento };
    const doc = Object.assign({}, t);
    if (/^\d{4}-\d{2}-\d{2}$/.test(b.giorno || "")) doc.giorno = b.giorno;
    if (typeof b.ora === "string" && /^(\d{2}:\d{2})?$/.test(b.ora)) doc.ora = b.ora;
    if (["mattina", "pomeriggio", "giornata"].includes(b.momento)) doc.momento = b.momento;
    if (b.testo) doc.testo = String(b.testo).slice(0, 300);
    if (b.dettaglio) doc.dettaglio = String(b.dettaglio).slice(0, 2000);
    doc.prima = (t.prima || []).concat([Object.assign({ at: new Date().toISOString() }, prima)]).slice(-5);
    await putDoc("task", id, doc);
    res.json({ ok: true, prima, ora: { giorno: doc.giorno, ora: doc.ora, testo: doc.testo } });
  }));

  app.get("/api/bridge/info", auth, wrap(async (req, res) => {
    const { rows } = await pool.query("SELECT name,username,attio_email,role FROM users WHERE active ORDER BY name");
    const { rows: m } = await pool.query("SELECT key,value FROM meta WHERE key LIKE 'bridge_%'");
    res.json({ users: rows, last: Object.fromEntries(m.map(r => [r.key, r.value])) });
  }));

  return { status: async () => { const { rows: m } = await pool.query("SELECT key,value FROM meta WHERE key LIKE 'bridge_%'"); return Object.assign({ configured: !!TOKEN() }, Object.fromEntries(m.map(r => [r.key, r.value]))); } };
};
