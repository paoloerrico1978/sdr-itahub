// Apollo on demand: dalla scheda azienda cerca su Apollo le persone di quell'azienda (gratis, senza email),
// l'SDR sceglie chi aggiungere e solo quelle vengono arricchite (consuma crediti Apollo) e create come contatti.
// Serve la variabile d'ambiente APOLLO_API_KEY (chiave API di Apollo con accesso a mixed_people/api_search e people/bulk_match).
const BASE = process.env.APOLLO_BASE || "https://api.apollo.io/api/v1";

function domainOf(v) {
  const s = String(v || "").trim().toLowerCase();
  if (!s) return "";
  const m = s.includes("@") ? s.split("@").pop() : s.replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[\/?#]/)[0];
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(m) ? m : "";
}
const WEBMAIL = /^(gmail|googlemail|yahoo|hotmail|outlook|live|libero|virgilio|alice|tin|tiscali|icloud|me|msn|aol|fastwebnet|email|pec|legalmail|inwind|katamail)\./;

// Ruoli che servono agli SDR: marketing (con comunicazione), tech, HR. Gli altri non si portano in Ponte.
const RUOLI_TITOLI = ["marketing", "brand", "digital", "communication", "comunicazione", "ecommerce", "growth", "cmo", "IT", "CTO", "CIO", "IT manager", "information technology", "sistemi informativi", "software", "developer", "technology", "data", "HR", "human resources", "risorse umane", "people", "talent", "recruiting", "personale", "CHRO"];
const RUOLI_OK = /marketing|\bbrand|e-?commerce|\bdigital|\bcontent|social|advertis|growth|\bcmo\b|communicat|comunicaz|ufficio stampa|public relation|\bpr\b|\bit\b|\bict\b|sistemi informativi|informatic|\bcto\b|\bcio\b|\bciso\b|software|develop|sviluppat|programm|sistemista|\bsystem|network|\bdata\b|devops|cloud|cyber|security|infrastru|tecnolog|technolog|\bhr\b|human resource|risorse umane|\bpeople\b|talent|recruit|selezione del personale|personale|\bchro\b|hrbp|payroll|welfare|formazione|training|learning/i;
module.exports = function apollo({ app, pool, wrap, needUser, needAdmin, putDoc, domainForApollo, logExt, bdgCheck }) {
  const log = (...a) => { if (logExt) logExt(...a); };
  const key = () => process.env.APOLLO_API_KEY || "";
  async function call(path, body) {
    const r = await fetch(BASE + path, { method: "POST", headers: { "Content-Type": "application/json", "Cache-Control": "no-cache", "x-api-key": key() }, body: JSON.stringify(body) });
    const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch (e) {}
    const az = /bulk_match/.test(path) ? "Aggiungi persone (arricchimento)" : /mixed_people/.test(path) ? "Cerca persone" : /mixed_companies|organizations/.test(path) ? "Cerca aziende" : path;
    const cr = /bulk_match/.test(path) ? (j.credits_consumed != null ? j.credits_consumed : (j.matches || []).filter(m => m && m.id).length) : 0;
    log("Apollo", az, r.ok ? cr : 0, r.ok, { rif: (body && (body.q_organization_domains_list || []).join(", ")) || (/bulk_match/.test(path) ? ((body.details || []).length + " persone") : ""), errore: r.ok ? "" : "HTTP " + r.status });
    if (!r.ok) { const e = new Error(r.status === 401 || r.status === 403 ? "Apollo rifiuta la chiave API (controlla APOLLO_API_KEY e i permessi della chiave)" : r.status === 429 ? "Troppe richieste ad Apollo: riprova tra qualche minuto" : "Apollo ha risposto con un errore (" + r.status + ")" + (j.error ? ": " + String(j.error).slice(0, 200) : "")); e.status = 502; throw e; }
    return j;
  }
  async function companyItems(aid) {
    const { rows } = await pool.query("SELECT id,data FROM docs WHERE col='contatti' AND NOT deleted ORDER BY id");
    const items = []; let maxC = 0;
    for (const b of rows) for (const x of (b.data.items || [])) { maxC = Math.max(maxC, parseInt(String(x.id).replace(/\D/g, ""), 10) || 0); if (x.aid === aid) items.push(x); }
    return { blocks: rows, items, maxC };
  }
  function domainsOf(items) {
    const d = new Set();
    for (const x of items) { const w = domainOf(x.web); if (w) d.add(w); }
    if (!d.size) for (const x of items) { const e = domainOf(x.em); if (e && !WEBMAIL.test(e)) d.add(e); }
    return [...d].slice(0, 5);
  }

  app.get("/api/apollo/status", needUser, (req, res) => res.json({ ok: !!key() }));

  // 0) nuove aziende: ricerca aziende su Apollo con filtri (1 credito Apollo per pagina), segnando quelle già in Ponte
  app.post("/api/apollo/companies", needAdmin, wrap(async (req, res) => {
    if (!key()) return res.status(400).json({ error: "Apollo non è ancora collegato: manca la chiave API (APOLLO_API_KEY)" });
    const b = req.body || {}; const arr = v => (Array.isArray(v) ? v : String(v || "").split(/[;\n]/)).map(x => String(x).trim()).filter(Boolean).slice(0, 10);
    const body = { page: Math.max(1, Math.min(50, parseInt(b.page, 10) || 1)), per_page: 50 };
    const loc = arr(b.loc); if (loc.length) body.organization_locations = loc;
    const kw = arr(String(b.kw || "").split(",")); if (kw.length) body.q_organization_keyword_tags = kw;
    const emp = arr(b.emp).filter(x => /^\d+,\d+$/.test(x)); if (emp.length) body.organization_num_employees_ranges = emp;
    if (b.name) body.q_organization_name = String(b.name).slice(0, 100);
    if (!loc.length && !kw.length && !body.q_organization_name) return res.status(400).json({ error: "Metti almeno la zona, una parola chiave o il nome" });
    const j = await call("/mixed_companies/search", body);
    // già in Ponte: stesso dominio del sito o stesso nome
    const { rows } = await pool.query("SELECT data FROM docs WHERE col='contatti' AND NOT deleted");
    const doms = new Set(), names = new Set();
    for (const bl of rows) for (const x of (bl.data.items || [])) { const d = domainOf(x.web); if (d) doms.add(d); if (x.az) names.add(String(x.az).trim().toLowerCase()); }
    const list = (j.organizations || []).concat(j.accounts || []);
    const seen = new Set(); const out = [];
    for (const o of list) {
      const id = String(o.organization_id || o.id || ""); if (!id || seen.has(id)) continue; seen.add(id);
      const dom = domainOf(o.primary_domain || o.website_url);
      out.push({ id, nome: o.name || "", web: o.website_url || (dom ? "https://" + dom : ""), dom, lia: o.linkedin_url || "", tel: (o.primary_phone && o.primary_phone.number) || o.phone || o.sanitized_phone || "",
        set: o.industry || "", dip: o.estimated_num_employees || "", cit: o.city || "", reg: o.state || "", paese: o.country || "",
        gia: !!((dom && doms.has(dom)) || names.has(String(o.name || "").trim().toLowerCase())) });
    }
    const pg = j.pagination || {};
    res.json({ ok: true, page: body.page, total: pg.total_entries || out.length, pages: pg.total_pages || 1, aziende: out });
  }));

  // 1) ricerca: chi c'è su Apollo per il dominio dell'azienda (non consuma crediti)
  app.post("/api/apollo/search", needUser, wrap(async (req, res) => {
    if (!key()) return res.status(400).json({ error: "Apollo non è ancora collegato: manca la chiave API (APOLLO_API_KEY)" });
    const aid = String((req.body || {}).aid || "");
    const { items } = await companyItems(aid);
    if (!items.length) return res.status(404).json({ error: "Azienda non trovata" });
    let domains = (req.body.domain ? [domainOf(req.body.domain)] : domainsOf(items)).filter(Boolean);
    if (!domains.length && domainForApollo) { const d = await domainForApollo(aid, "u" + req.user.id); if (d) domains = [d]; }
    if (!domains.length) return res.status(400).json({ error: "Non trovo il sito dell'azienda: aggiungilo nei Dati azienda (Sito web) oppure scrivi la P.IVA nell'Arricchitore e riprova", needDomain: true });
    const page = Math.max(1, Math.min(20, parseInt((req.body || {}).page, 10) || 1));
    // solo marketing (e comunicazione), tech e HR: si chiede ad Apollo per titolo e si filtra di nuovo qui
    let j = await call("/mixed_people/api_search", { q_organization_domains_list: domains, person_titles: RUOLI_TITOLI, include_similar_titles: true, page, per_page: 50 });
    if (!(j.people || []).length && page === 1) j = await call("/mixed_people/api_search", { q_organization_domains_list: domains, page, per_page: 100 });
    const tutti = (j.people || []).length; j.people = (j.people || []).filter(p => RUOLI_OK.test(p.title || ""));
    const known = new Set(items.map(x => String(x.apollo || "")).filter(Boolean));
    const people = (j.people || []).map(p => ({
      id: p.id, n: p.first_name || "", c: p.last_name || p.last_name_obfuscated || "", t: p.title || "",
      email: !!(p.has_email || p.email), tel: !!(p.has_direct_phone === true || p.has_direct_phone === "Yes"),
      citta: [p.city, p.country].filter(Boolean).join(", ") || (p.has_city ? "" : ""), gia: known.has(String(p.id)),
    }));
    res.json({ ok: true, domains, total: people.length, scartati: tutti - people.length, page, people, filtro: "marketing, tech e HR" });
  }));

  // 2) aggiunta: arricchisce solo le persone scelte (crediti Apollo) e le crea come contatti dell'azienda
  app.post("/api/apollo/add", needUser, wrap(async (req, res) => {
    if (!key()) return res.status(400).json({ error: "Apollo non è ancora collegato: manca la chiave API (APOLLO_API_KEY)" });
    const aid = String((req.body || {}).aid || "");
    const ids = [...new Set(((req.body || {}).ids || []).map(String).filter(x => /^[A-Za-z0-9]{6,40}$/.test(x)))].slice(0, 25);
    if (!ids.length) return res.status(400).json({ error: "Scegli almeno una persona" });
    const cell = (req.body || {}).cell !== false; // scelta utente 9/12: sempre email e cellulare // anche il cellulare: arriva dopo, da Apollo, sull'indirizzo di ritorno (8 crediti in più a persona trovata)
    if (bdgCheck) try { await bdgCheck("Apollo", ids.length); } catch (e) { return res.status(e.status || 429).json({ error: e.message }); }
    const found = [];
    for (let i = 0; i < ids.length; i += 10) {
      const j = await call("/people/bulk_match?reveal_personal_emails=false&reveal_phone_number=" + (cell ? "true&webhook_url=" + encodeURIComponent(hookUrl(req)) : "false"), { details: ids.slice(i, i + 10).map(id => ({ id })) });
      for (const m of (j.matches || [])) if (m && m.id) found.push(m);
    }
    const s = v => String(v || "").trim().slice(0, 200);
    const client = await pool.connect(); const added = [], skipped = [];
    try {
      await client.query("BEGIN");
      await client.query("LOCK TABLE docs IN SHARE ROW EXCLUSIVE MODE");
      const { rows: blocks } = await client.query("SELECT id,data FROM docs WHERE col='contatti' AND NOT deleted ORDER BY id");
      let maxC = 0, base = null; const seen = new Set();
      for (const bl of blocks) for (const x of (bl.data.items || [])) {
        maxC = Math.max(maxC, parseInt(String(x.id).replace(/\D/g, ""), 10) || 0);
        if (x.aid === aid) { if (!base) base = x; for (const k of [x.apollo, x.em, x.li]) if (k) seen.add(String(k).toLowerCase()); }
      }
      if (!base) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Azienda non trovata" }); }
      const now = new Date().toISOString(); const nuovi = [];
      for (const m of found) {
        const em = s(m.email && !/email_not_unlocked|domain\.com$/.test(m.email) ? m.email : ""), li = s(m.linkedin_url);
        if ([String(m.id), em, li].some(k => k && seen.has(k.toLowerCase()))) { skipped.push(m.id); continue; }
        const c = { n: s(m.first_name), c: s(m.last_name), t: s(m.title), em, li, sen: s(m.seniority), dep: s((m.departments || [])[0]), apollo: String(m.id) };
        for (const k of ["az", "set", "web", "lia", "cit", "ind", "reg", "dip"]) if (base[k] != null && base[k] !== "") c[k] = base[k];
        c.aid = aid; c.id = "c" + String(++maxC).padStart(4, "0"); c.nuovo = true; c.da = "u" + req.user.id; c.creato = now; c.fonte = "apollo";
        for (const k of Object.keys(c)) if (c[k] === "") delete c[k];
        nuovi.push(c); added.push({ id: c.id, nome: [c.n, c.c].filter(Boolean).join(" ") }); [c.apollo, c.em, c.li].forEach(k => k && seen.add(k.toLowerCase()));
      }
      let last = blocks[blocks.length - 1], nb = blocks.length;
      while (nuovi.length) {
        if (last && (last.data.items || []).length < 100) {
          const room = 100 - last.data.items.length; const items = last.data.items.concat(nuovi.splice(0, room));
          await putDoc("contatti", last.id, { items, n: items.length }, client); last = null;
        } else { const items = nuovi.splice(0, 100); await putDoc("contatti", "b" + String(nb++).padStart(2, "0"), { items, n: items.length }, client); }
      }
      await client.query("COMMIT");
    } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; } finally { client.release(); }
    res.json({ ok: true, added, skipped: skipped.length, missing: ids.length - found.length, cell });
  }));
  // Cellulari: Apollo li manda qui qualche minuto dopo (webhook). La chiave k è derivata dalla chiave API, nessun login.
  const hookKey = () => require("crypto").createHmac("sha256", key() || "x").update("ponte-telefoni").digest("hex").slice(0, 32);
  const hookUrl = req => (process.env.PUBLIC_URL || ("https://" + req.get("host"))).replace(/\/$/, "") + "/api/apollo/telefoni?k=" + hookKey();
  app.post("/api/apollo/telefoni", wrap(async (req, res) => {
    const k = String(req.query.k || ""), h = hookKey();
    if (k.length !== h.length || !require("crypto").timingSafeEqual(Buffer.from(k), Buffer.from(h))) return res.status(401).json({ error: "no" });
    const b = req.body || {}, tel = new Map();
    for (const p of (Array.isArray(b.people) ? b.people : [])) {
      const L = (p && Array.isArray(p.phone_numbers) ? p.phone_numbers : []).filter(x => x && (x.sanitized_number || x.raw_number));
      const m = L.find(x => /mobile/i.test(x.type_cd || "")) || L[0]; if (p && p.id && m) tel.set(String(p.id), String(m.sanitized_number || m.raw_number).slice(0, 40));
    }
    let n = 0;
    if (tel.size) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN"); await client.query("LOCK TABLE docs IN SHARE ROW EXCLUSIVE MODE");
        const { rows: blocks } = await client.query("SELECT id,data FROM docs WHERE col='contatti' AND NOT deleted ORDER BY id");
        for (const bl of blocks) { let ch = false;
          const items = (bl.data.items || []).map(x => { const t = x.apollo && tel.get(String(x.apollo)); if (!t) return x; const y = Object.assign({}, x); ch = true; n++;
            if (!y.tel) y.tel = t; else if (String(y.tel).replace(/\D/g, "").slice(-9) !== t.replace(/\D/g, "").slice(-9)) y.x = Object.assign({}, y.x || {}, { "Cellulare (Apollo)": t }); return y; });
          if (ch) await putDoc("contatti", bl.id, Object.assign({}, bl.data, { items, n: items.length }), client); }
        await client.query("COMMIT");
      } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; } finally { client.release(); }
    }
    log("Apollo", "Cellulari (arricchimento)", Number(b.credits_consumed) || tel.size * 8, true, { rif: tel.size + " cellulari trovati su " + ((b.people || []).length) + " persone" });
    res.json({ ok: true, n });
  }));
};
