/* Investment Council v0.2 Beta Service Worker.
   Cache ownership: ONLY names with the "investment-council-" prefix belong
   to this app family. Activation deletes old caches of THIS app only —
   caches of other apps on the same origin are never touched.
   Only this scope's same-origin GET requests are handled. Navigation
   requests may fall back to the cached app shell; missing JS/JSON/images
   are NEVER answered with HTML. Consultation data is never cached. */
var CACHE = "investment-council-v0.2-beta-1";
var PREFIX = "investment-council-";
var SHELL = ["./", "./index.html", "./styles.css", "./app.js", "./manifest.webmanifest",
  "./core/contracts.js", "./core/snapshot.js", "./core/margin_engine.js", "./core/portfolio_engine.js",
  "./core/decision_engine.js", "./core/orchestrator.js", "./core/nlu.js", "./core/consultation.js", "./core/rules.json",
  "./icons/icon-192.png", "./icons/icon-512.png", "./icons/apple-touch-icon.png"];
self.addEventListener("install", function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(SHELL); }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener("activate", function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.indexOf(PREFIX) === 0 && k !== CACHE; })
      .map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});
self.addEventListener("fetch", function (e) {
  var url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin || url.pathname.indexOf(self.registration.scope.replace(self.location.origin, "")) !== 0) return;
  if (e.request.mode === "navigate") {
    e.respondWith(fetch(e.request).catch(function () { return caches.open(CACHE).then(function (c) { return c.match("./index.html"); }); }));
    return;
  }
  e.respondWith(caches.open(CACHE).then(function (c) {
    return c.match(e.request).then(function (hit) { return hit || fetch(e.request); });
  }));
});
