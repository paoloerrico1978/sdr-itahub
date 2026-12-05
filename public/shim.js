// Strato dati del CRM: espone a index.html la stessa interfaccia (collection/doc/onSnapshot)
// usata dalla prima versione, ma parla con il server Node/Postgres. Aggiorna ogni 4 secondi.
(function () {
  "use strict";
  const store = new Map(); // col -> Map(id -> data)
  const listeners = new Set();
  let seq = 0, timer = null, syncing = null, ready = false;

  function colMap(c) { if (!store.has(c)) store.set(c, new Map()); return store.get(c); }
  async function api(method, url, body) {
    if (window.PONTE_SOLO_LETTURA && method !== "GET") { const e = new Error("Stai vedendo Ponte come un altro utente: sola lettura. Torna alla tua vista per modificare."); e.code = "readonly"; throw e; }
    const r = await fetch(url, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined, credentials: "same-origin" });
    if (r.status === 401) { location.href = "/login"; throw Object.assign(new Error("login"), { code: "unauthenticated" }); }
    let j = {}; try { j = await r.json(); } catch (e) {}
    if (!r.ok) { const e = new Error(j.error || "Errore " + r.status); e.code = r.status === 403 ? "invalid_argument" : r.status === 404 ? "not_found" : "unknown"; throw e; }
    return j;
  }
  function matches(data, wh) {
    for (const [f, op, v] of wh) {
      const x = data[f];
      if (op === "==" && x !== v) return false;
      if (op === ">=" && !(x >= v)) return false;
      if (op === "<=" && !(x <= v)) return false;
      if (op === ">" && !(x > v)) return false;
      if (op === "<" && !(x < v)) return false;
    }
    return true;
  }
  function snapDoc(id, data) { return { id, exists: !!data, data: () => data }; }
  function notify(changedCols) {
    for (const l of listeners) {
      if (changedCols && !changedCols.has(l.col)) continue;
      const m = colMap(l.col); const now = new Map();
      for (const [id, d] of m) if (matches(d, l.where)) now.set(id, d);
      const changes = [];
      for (const [id, d] of now) { const old = l.seen.get(id); if (old === undefined) changes.push({ type: "added", doc: snapDoc(id, d) }); else if (old !== d) changes.push({ type: "modified", doc: snapDoc(id, d) }); }
      for (const [id, d] of l.seen) if (!now.has(id)) changes.push({ type: "removed", doc: snapDoc(id, d) });
      if (!changes.length && l.fired) continue;
      l.seen = now; l.fired = true;
      const docs = [...now].map(([id, d]) => snapDoc(id, d));
      try { l.cb({ docs, docChanges: () => changes, metadata: { fromCache: false } }); } catch (e) { console.error(e); }
    }
  }
  async function sync() {
    if (syncing) return syncing;
    syncing = (async () => {
      try {
        const j = await api("GET", "/api/sync?since=" + seq);
        const cols = new Set();
        for (const d of j.docs) { cols.add(d.col); if (d.deleted) colMap(d.col).delete(d.id); else colMap(d.col).set(d.id, d.data); }
        seq = j.seq; ready = true;
        if (j.ver) { if (!sync.ver) sync.ver = j.ver; else if (j.ver !== sync.ver && !sync.nuova) { sync.nuova = true; try { window.dispatchEvent(new Event("ponte-nuova-versione")); } catch (e) {} } }
        const first = !notify.first; notify.first = true;
        if (first) notify(null); else if (cols.size) notify(cols);
      } catch (e) { if (e.code !== "unauthenticated") console.warn("sync", e.message); }
      finally { syncing = null; }
    })();
    return syncing;
  }
  function start() { if (timer) return; sync(); timer = setInterval(() => { if (!document.hidden) sync(); }, 4000); document.addEventListener("visibilitychange", () => { if (!document.hidden) sync(); }); }

  function query(col, where) {
    return {
      where: (f, op, v) => query(col, where.concat([[f, op, v]])),
      onSnapshot(cb, err) {
        const l = { col, where, cb, err, seen: new Map(), fired: false }; listeners.add(l);
        if (ready) notify(new Set([col]));
        start();
        return () => listeners.delete(l);
      },
    };
  }
  function doc(col, id) {
    id = id || (Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
    const url = "/api/docs/" + encodeURIComponent(col) + "/" + encodeURIComponent(id);
    const local = (d) => { if (d) colMap(col).set(id, d); else colMap(col).delete(id); notify(new Set([col])); };
    return {
      id,
      async get() { await sync(); return snapDoc(id, colMap(col).get(id)); },
      async set(data) { await api("PUT", url, data); local(data); sync(); },
      async update(data) { await api("PATCH", url, data); local(Object.assign({}, colMap(col).get(id) || {}, data)); sync(); },
      async delete() { await api("DELETE", url); local(null); sync(); },
    };
  }
  const db = { collection: (col) => Object.assign(query(col, []), { doc: (id) => doc(col, id) }) };

  let me = null, people = null;
  const user = {
    async me(fresh) { if (!me || fresh) me = await api("GET", "/api/me"); return { id: me.id, name: me.name, role: me.role, username: me.username, profilo: me.profilo || {} }; },
    async profiles(ids) { if (!people) people = await api("GET", "/api/people"); const o = {}; for (const id of ids) if (people[id]) o[id] = { name: people[id] }; return o; },
    async can() { return true; },
    async isOwner() { await user.me(); return me.role === "admin" || me.role === "superadmin"; },
  };
  window.CRM = { api, db, user, sync };
  window.claude = { use: async (k) => (k === "db" ? db : k === "user" ? user : null) };
})();
