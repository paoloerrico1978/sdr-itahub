"use strict";
// Connettore Attio: ogni chiamata, esito, nota e task salvati nel CRM finiscono in una coda
// e vengono inviati ad Attio (https://api.attio.com/v2) sull'azienda e sulla persona giuste.
const API = process.env.ATTIO_API_BASE || "https://api.attio.com/v2";
const KEY = () => (process.env.ATTIO_API_KEY || "").trim();
const TZ = process.env.TZ_CRM || "Europe/Rome";
let pool = null;
let busy = false;

const LC = { nr: "Non risponde", ric: "Richiamare", int: "Interessato", demo: "Demo fissata", app: "Demo fissata", no: "Non interessato", nref: "Referente non corretto", err: "Numero errato", nt: "No target", priv: "Numero privato", li: "Inviato msg LinkedIn", lic: "Richiesto collegamento LinkedIn" };
const LA = { in: "In lavorazione", int: "Interessata", demo: "Demo fissata", no: "Non interessata", nt: "Non in target", chiusa: "Chiusa" };
const LCH = { vinta: "Vinto", persa: "Perso", nonposs: "Non lavorabile", altro: "Altro" };

class AttioError extends Error { constructor(status, body) { super("Attio " + status + ": " + String(body).slice(0, 400)); this.status = status; } }

async function call(method, path, body) {
  const r = await fetch(API + path, {
    method, headers: { Authorization: "Bearer " + KEY(), "Content-Type": "application/json", Accept: "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const txt = await r.text();
  if (!r.ok) throw new AttioError(r.status, txt);
  return txt ? JSON.parse(txt) : {};
}

// ---------- utilità ----------
function fmtRome(iso) {
  try { return new Date(iso).toLocaleString("it-IT", { timeZone: TZ, weekday: "short", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }); } catch (e) { return iso; }
}
function romeToISO(day, time) {
  // giorno "YYYY-MM-DD" e ora "HH:MM" intese come ora italiana -> ISO UTC
  const [y, m, d] = day.split("-").map(Number); const [hh, mm] = (time || "09:00").split(":").map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(guess));
  const g = k => Number(parts.find(p => p.type === k).value);
  const shown = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour") % 24, g("minute"));
  return new Date(guess - (shown - guess)).toISOString();
}
function domainOf(url) {
  if (!url) return "";
  try { return new URL(/^https?:/i.test(url) ? url : "https://" + url).hostname.replace(/^www\./i, "").toLowerCase(); } catch (e) { return ""; }
}
const FREEMAIL = /^(gmail|googlemail|hotmail|outlook|live|yahoo|libero|virgilio|tiscali|alice|tin|icloud|me|fastwebnet|email|pec)\./i;

async function contactById(cid) {
  const { rows } = await pool.query(
    "SELECT item FROM docs, jsonb_array_elements(data->'items') item WHERE col='contatti' AND NOT deleted AND item->>'id'=$1 LIMIT 1", [cid]);
  return rows[0] ? rows[0].item : null;
}
async function companyById(aid) {
  const { rows } = await pool.query(
    "SELECT item FROM docs, jsonb_array_elements(data->'items') item WHERE col='contatti' AND NOT deleted AND item->>'aid'=$1 LIMIT 1", [aid]);
  return rows[0] ? rows[0].item : null;
}
async function link(kind, localId) { const { rows } = await pool.query("SELECT attio_id FROM attio_links WHERE kind=$1 AND local_id=$2", [kind, localId]); return rows[0] ? rows[0].attio_id : null; }
async function saveLink(kind, localId, attioId) { await pool.query("INSERT INTO attio_links(kind,local_id,attio_id) VALUES($1,$2,$3) ON CONFLICT (kind,local_id) DO UPDATE SET attio_id=EXCLUDED.attio_id", [kind, localId, attioId]); }

// ---------- record azienda e persona ----------
async function ensureCompany(aid, c) {
  const have = await link("company", aid); if (have) return have;
  if (!c) c = await companyById(aid);
  if (!c) return null;
  const name = c.az || "Senza azienda";
  const dom = domainOf(c.web);
  let id = null;
  if (dom) {
    const r = await call("PUT", "/objects/companies/records?matching_attribute=domains", { data: { values: { domains: [{ domain: dom }] } } });
    id = r.data.id.record_id;
    // Imposta il nome solo se Attio non ne ha uno
    const nm = r.data.values && r.data.values.name;
    if (!nm || !nm.length) await call("PATCH", "/objects/companies/records/" + id, { data: { values: { name } } }).catch(() => {});
  } else {
    const q = await call("POST", "/objects/companies/records/query", { filter: { name }, limit: 1 });
    if (q.data && q.data.length) id = q.data[0].id.record_id;
    else id = (await call("POST", "/objects/companies/records", { data: { values: { name } } })).data.id.record_id;
  }
  await saveLink("company", aid, id);
  return id;
}

async function ensurePerson(cid, c, companyId) {
  const have = await link("person", cid); if (have) return have;
  if (!c) c = await contactById(cid);
  if (!c) return null;
  const full = ((c.n || "") + " " + (c.c || "")).trim() || "Senza nome";
  const base = { name: [{ first_name: c.n || "", last_name: c.c || "", full_name: full }] };
  if (c.em) base.email_addresses = [c.em];
  const extra = {};
  if (companyId) extra.company = [{ target_object: "companies", target_record_id: companyId }];
  if (c.t) extra.job_title = c.t;
  if (c.tel) extra.phone_numbers = [{ original_phone_number: c.tel, country_code: "IT" }];
  if (c.li) extra.linkedin = c.li;
  const send = async values => c.em
    ? call("PUT", "/objects/people/records?matching_attribute=email_addresses", { data: { values } })
    : call("POST", "/objects/people/records", { data: { values } });
  let r;
  try { r = await send(Object.assign({}, base, extra)); }
  catch (e) {
    if (e.status !== 400) throw e;
    // Se un campo facoltativo non è accettato (es. formato telefono), riprova col minimo indispensabile
    const minimal = Object.assign({}, base); if (extra.company) minimal.company = extra.company;
    r = await send(minimal);
  }
  const id = r.data.id.record_id;
  await saveLink("person", cid, id);
  return id;
}

async function createNote(parentObject, parentId, title, lines, at) {
  const body = { data: { parent_object: parentObject, parent_record_id: parentId, title: title.slice(0, 200), format: "plaintext", content: lines.filter(l => l != null).join("\n").slice(0, 9000) } };
  if (at && new Date(at) <= new Date()) body.data.created_at = new Date(at).toISOString();
  await call("POST", "/notes", body);
}

async function createTask(content, deadlineISO, linked, assigneeEmail) {
  const data = { content: content.slice(0, 2000), format: "plaintext", deadline_at: deadlineISO || null, is_completed: false, linked_records: linked, assignees: assigneeEmail ? [{ workspace_member_email_address: assigneeEmail }] : [] };
  try { return (await call("POST", "/tasks", { data })).data.id.task_id; }
  catch (e) {
    if (e.status === 400 && data.assignees.length) { data.assignees = []; return (await call("POST", "/tasks", { data })).data.id.task_id; }
    throw e;
  }
}

// ---------- lavori in coda ----------
async function handle(job) {
  const p = job.payload; const sdr = (p.user && p.user.name) || "BDR";
  if (job.kind === "contact_event") {
    const c = await contactById(p.cid); if (!c) return;
    const companyId = await ensureCompany(c.aid, c);
    const personId = await ensurePerson(p.cid, c, companyId);
    const ev = p.ev; const esito = ev.esito ? (LC[ev.esito] || ev.esito) : "";
    const title = ev.tipo === "chiamata" ? "📞 Chiamata BDR" + (esito ? " · " + esito : "") : ev.tipo === "soppresso" ? "🚫 Contatto soppresso dal BDR" : ev.tipo === "ripristino" ? "↩️ Contatto ripristinato" : "📝 Nota BDR";
    const lines = [
      "BDR: " + sdr, "Quando: " + fmtRome(ev.at), "Contatto: " + ((c.n || "") + " " + (c.c || "")).trim() + (c.t ? " (" + c.t + ")" : ""),
      c.tel ? "Telefono: " + c.tel : null, ev.campagna ? "Campagna: " + ev.campagna : null, esito ? "Esito: " + esito : null, ev.richiamo ? "Richiamo: " + ev.richiamo : null,
      ev.nota ? "" : null, ev.nota || null, "", "Inviato da Ponte (CRM BDR)",
    ];
    await createNote(personId ? "people" : "companies", personId || companyId, title, lines, ev.at);
    if (ev.esito === "ric" && ev.richiamo) {
      const linked = []; if (personId) linked.push({ target_object: "people", target_record_id: personId }); if (companyId) linked.push({ target_object: "companies", target_record_id: companyId });
      await createTask("Richiamare " + ((c.n || "") + " " + (c.c || "")).trim() + " · " + (c.az || "") + (ev.nota ? " · " + ev.nota.replace(/\s+/g, " ").slice(0, 300) : ""),
        romeToISO(ev.richiamo, "09:00"), linked, p.user && p.user.attio_email);
    }
    return;
  }
  if (job.kind === "company_event") {
    const companyId = await ensureCompany(p.aid); if (!companyId) return;
    const ev = p.ev; const esito = ev.esito ? (LA[ev.esito] || ev.esito) + (ev.chiusura ? " · " + (LCH[ev.chiusura] || ev.chiusura) : "") : "";
    const title = ev.tipo === "chiamata" ? "📞 Chiamata al centralino" + (esito ? " · " + esito : "") : (esito ? "🏢 Feedback azienda · " + esito : "📝 Nota azienda");
    await createNote("companies", companyId, title, ["BDR: " + sdr, "Quando: " + fmtRome(ev.at), ev.campagna ? "Campagna: " + ev.campagna : null, esito ? "Esito azienda: " + esito : null, ev.nota ? "" : null, ev.nota || null, "", "Inviato da Ponte (CRM BDR)"], ev.at);
    return;
  }
  if (job.kind === "task_create") {
    if (await link("task", p.tid)) return;
    const t = p.task; const linked = [];
    if (t.aid) { const co = await ensureCompany(t.aid); if (co) linked.push({ target_object: "companies", target_record_id: co }); }
    if (t.cid) { const c = await contactById(t.cid); if (c) { const pe = await ensurePerson(t.cid, c, linked[0] && linked[0].target_record_id); if (pe) linked.push({ target_object: "people", target_record_id: pe }); } }
    const content = (t.campagna ? "[" + t.campagna + "] " : "") + t.testo + (t.ora || !t.momento ? "" : " (" + t.momento + ")");
    const id = await createTask(content, romeToISO(t.giorno, t.ora || (t.momento === "pomeriggio" ? "14:00" : "09:00")), linked, p.user && p.user.attio_email);
    await saveLink("task", p.tid, id);
    if (t.fatto) await call("PATCH", "/tasks/" + id, { data: { is_completed: true } });
    return;
  }
  if (job.kind === "task_status") {
    const id = p.attio_id || await link("task", p.tid);
    if (!id) { const err = new Error("Task non ancora creato in Attio"); err.retry = true; throw err; }
    await call("PATCH", "/tasks/" + id, { data: { is_completed: !!p.done } });
  }
}

async function enqueue(kind, payload) { await pool.query("INSERT INTO attio_queue(kind,payload) VALUES($1,$2)", [kind, JSON.stringify(payload)]); }

async function onWrite({ col, id, prev, next, user }) {
  if (!pool || process.env.ATTIO_SYNC === "off") return;
  const u = user ? { name: user.name, attio_email: user.attio_email || null } : null;
  if ((col === "stato" || col === "aziende") && next) {
    const before = (prev && prev.storico) || []; const after = next.storico || [];
    for (const ev of after.slice(before.length)) {
      if (ev.tipo === "click") continue; // il clic sul numero è solo un'attività in Ponte, non va su Attio
      // id per campagna: "c0012@campagna" → contatto c0012; la campagna finisce nella nota
      const base = String(id).split("@")[0], camp = (String(id).split("@")[1] || "").split(":")[0];
      const ev2 = (!ev.campagna && camp && camp !== "generale") ? Object.assign({}, ev, { campagna: next.campagna || camp }) : ev;
      if (col === "stato") await enqueue("contact_event", { cid: base, ev: ev2, user: u });
      else await enqueue("company_event", { aid: base, ev: ev2, user: u });
    }
  }
  if (col === "demo" && next && next.deal_id) {
    const before = (prev && prev.esitiSdr) || []; const after = next.esitiSdr || [];
    for (const ev of after.slice(before.length)) await enqueue("demo_esito", { deal_id: next.deal_id, demo: { nome: next.nome, azienda: next.azienda, meeting: next.meeting }, ev, user: u });
  }
  // i richiami nati da un esito "Da richiamare" hanno già il loro task su Attio
  // task arrivati da Attio: si rimanda solo il "fatto"
  if (col === "task" && next && next.attio_id && prev && !!prev.fatto !== !!next.fatto) await enqueue("task_status", { tid: id, attio_id: next.attio_id, done: !!next.fatto });
  if (col === "task" && next && !next.noAttio) {
    if (!prev) await enqueue("task_create", { tid: id, task: next, user: u });
    else if (!!prev.fatto !== !!next.fatto) await enqueue("task_status", { tid: id, done: !!next.fatto });
  }
}

async function tick() {
  if (busy || !KEY()) return; busy = true;
  try {
    for (let i = 0; i < 20; i++) {
      const client = await pool.connect(); let job;
      try {
        await client.query("BEGIN");
        const { rows } = await client.query("SELECT * FROM attio_queue WHERE status='pending' AND run_after<=now() ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED");
        job = rows[0];
        if (!job) { await client.query("COMMIT"); break; }
        try {
          await handle(job);
          await client.query("UPDATE attio_queue SET status='done',done_at=now(),last_error=NULL WHERE id=$1", [job.id]);
        } catch (e) {
          const attempts = job.attempts + 1;
          const permanent = e.status && e.status >= 400 && e.status < 500 && e.status !== 429 && e.status !== 404 && !e.retry;
          const failed = permanent || attempts >= 8;
          await client.query("UPDATE attio_queue SET attempts=$2,status=$3,last_error=$4,run_after=now()+($5||' seconds')::interval WHERE id=$1",
            [job.id, attempts, failed ? "failed" : "pending", e.message.slice(0, 1000), String(Math.min(3600, 15 * 2 ** attempts))]);
          console.error("Attio job", job.id, job.kind, e.message);
          if (e.status === 401 || e.status === 403) { await client.query("COMMIT"); break; }
        }
        await client.query("COMMIT");
      } catch (e) { await client.query("ROLLBACK").catch(() => {}); console.error("Attio worker", e.message); break; }
      finally { client.release(); }
      await new Promise(r => setTimeout(r, 150)); // resta sotto i limiti di frequenza di Attio
    }
  } finally { busy = false; }
}

async function status() {
  const { rows } = await pool.query(`SELECT
    count(*) FILTER (WHERE status='pending')::int AS pending,
    count(*) FILTER (WHERE status='failed')::int AS failed,
    count(*) FILTER (WHERE status='done' AND done_at>now()-interval '24 hours')::int AS done24h,
    count(*) FILTER (WHERE status='done')::int AS done FROM attio_queue`);
  const { rows: errs } = await pool.query("SELECT kind,last_error,created_at FROM attio_queue WHERE status='failed' OR (status='pending' AND attempts>0) ORDER BY id DESC LIMIT 5");
  return Object.assign({ configured: !!KEY(), paused: process.env.ATTIO_SYNC === "off" }, rows[0], { errors: errs });
}
async function test() {
  if (!KEY()) return { ok: false, error: "Manca la variabile ATTIO_API_KEY su Railway" };
  try { const r = await call("GET", "/self"); return { ok: !!r.active, workspace: r.workspace_name || r.workspace_slug || "", scopes: r.scope || "" }; }
  catch (e) { return { ok: false, error: e.message }; }
}

function init(p) {
  pool = p;
  setInterval(() => tick().catch(e => console.error("Attio tick", e.message)), 5000);
  if (KEY()) console.log("Sincronizzazione Attio attiva");
}

module.exports = { init, onWrite, status, test, _romeToISO: romeToISO };
