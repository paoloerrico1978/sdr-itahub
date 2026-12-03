// Service worker del CRM SDR: riceve "chiama questo numero" dal computer e mostra la notifica sul telefono.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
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
