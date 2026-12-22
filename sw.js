// Keeps the app itself on the device so it opens with no connection. The comics are never
// fetched from the network: they live in the app's own storage.
const VERSION = "shelf-v18";
const SHELL = ["./", "index.html", "styles.css", "app.js", "zip.js", "worker.js", "manifest.webmanifest",
  "icons/icon-180.png", "icons/icon-192.png", "icons/icon-512.png"];
self.addEventListener("install", (e) => { e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
// Online: take the newest app files (and refresh the saved copy). Offline, or no answer within 3 seconds: the saved copy.
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin) return;
  if (!SHELL.some((f) => new URL(f, self.registration.scope).pathname === u.pathname)) return; // only the app's own files
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const saved = () => cache.match(e.request, { ignoreSearch: true }).then((hit) => hit || cache.match("index.html"));
    const net = fetch(e.request, { cache: "no-cache" }).then((r) => { if (r.ok) cache.put(e.request, r.clone()); return r; });
    const timeout = new Promise((res) => setTimeout(res, 3000));
    try { const r = await Promise.race([net, timeout]); if (r) return r; } catch {}
    net.catch(() => {});
    return (await saved()) || net;
  })());
});
