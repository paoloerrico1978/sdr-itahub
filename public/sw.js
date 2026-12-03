// Service worker di Ponte: rende l'app installabile (pagina offline) e riceve "chiama questo numero" dal computer.
const CACHE = "ponte-v1";
const OFFLINE = '<!doctype html><html lang="it"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ponte · offline</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font:16px -apple-system,system-ui,Roboto,sans-serif;background:#f8f9fc;color:#161a26;text-align:center;padding:16px}@media (prefers-color-scheme:dark){body{background:#0e1017;color:#e9ebf3}}button{margin-top:14px;padding:10px 18px;border-radius:10px;border:0;background:#783afb;color:#fff;font:inherit;font-weight:600}</style><div><img src="/icon-192.png" width="72" height="72" alt="" style="border-radius:16px"><h1>Sei offline</h1><p>Ponte ha bisogno di internet per caricare contatti e task.</p><button onclick="location.reload()">Riprova</button></div></html>';
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(["/icon-192.png", "/icon-512.png", "/manifest.webmanifest"])).catch(() => {})); self.skipWaiting(); });
self.addEventListener("activate", e => e.waitUntil((async () => { for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k); await self.clients.claim(); })()));
// Solo le pagine: rete prima, pagina "sei offline" se manca la connessione. API e dati non passano mai dalla cache.
self.addEventListener("fetch", e => {
  const r = e.request;
  if (r.method !== "GET" || new URL(r.url).origin !== location.origin) return;
  if (r.mode === "navigate") { e.respondWith(fetch(r).catch(() => new Response(OFFLINE, { headers: { "Content-Type": "text/html; charset=utf-8" } }))); return; }
  if (/\/(icon-\d+|apple-touch-icon|favicon-32)\.png$/.test(new URL(r.url).pathname)) e.respondWith(caches.match(r).then(m => m || fetch(r)));
});
self.addEventListener("push", e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch (x) {}
  if (d.type !== "call" || !d.tel) return;
  const title = d.test ? "Prova riuscita 👍" : "📞 Chiama " + (d.nome || d.tel);
  const body = d.test ? "Le chiamate dal computer arriveranno così. Tocca per aprire." : d.tel + (d.az ? " · " + d.az : "") + "\nTocca per chiamare";
  e.waitUntil((async () => {
    // se la pagina Telefono è aperta e in primo piano, ci pensa lei
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    wins.forEach(w => w.postMessage({ type: "call", call: d }));
    await self.registration.showNotification(title, {
      body, tag: "crm-call", renotify: true, requireInteraction: true, icon: "/icon-192.png", badge: "/icon-192.png",
      vibrate: [200, 100, 200, 100, 200], data: d, actions: d.test ? [] : [{ action: "call", title: "📞 Chiama" }]
    });
  })());
});
self.addEventListener("notificationclick", e => {
  const d = e.notification.data || {}; e.notification.close();
  const url = "/telefono?n=" + encodeURIComponent(d.tel || "") + "&nome=" + encodeURIComponent(d.nome || "") + "&az=" + encodeURIComponent(d.az || "") + "&id=" + encodeURIComponent(d.id || "") + (d.test ? "&test=1" : "&auto=1");
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const w = wins.find(x => new URL(x.url).pathname === "/telefono");
    if (w) { try { await w.navigate(url); return w.focus(); } catch (x) {} }
    return self.clients.openWindow(url);
  })());
});
