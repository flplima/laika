/**
 * Laika service worker — caches the app shell so the UI still boots when the
 * server is unreachable, then lets the XState app machine show its
 * own offline banner and cached IndexedDB history instead of Chrome's dinosaur.
 *
 * Strategy:
 *   - `/api/*` and other origin mounts (`/robot`, `/public`): never touched.
 *   - Vite hashed assets (`/assets/*`): cache-first (content-addressed, immutable).
 *   - Navigation requests (`mode === "navigate"`): network-first, falling back
 *     to the cached `/` shell so cold offline reloads render the app.
 *   - Everything else under `/`: network-first with cache fallback (makes Vite
 *     dev-mode module requests work offline after one online load).
 */

const CACHE = "laika-shell-v1";
const SHELL = ["/", "/manifest.webmanifest", "/icon.svg"];

// Paths on this origin that belong to other mounts (see
// packages/core/http/mounts.ts) or to Vite's HMR channel.
const FOREIGN_PREFIXES = ["/api", "/robot", "/public", "/@", "/node_modules"];

function isForeign(pathname) {
  return FOREIGN_PREFIXES.some(
    (p) =>
      pathname === p || pathname.startsWith(p + "/") || pathname.startsWith(p),
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .catch(() => {
        // Offline install shouldn't block activation; the first online
        // navigation will populate the cache.
      })
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (isForeign(url.pathname)) return;

  // Content-addressed prod assets: cache-first.
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      caches.open(CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone());
        return res;
      }),
    );
    return;
  }

  // Navigations + dev modules: network-first, cache fallback, shell last resort.
  event.respondWith(
    caches.open(CACHE).then(async (cache) => {
      try {
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone());
        return res;
      } catch {
        const cached = await cache.match(req);
        if (cached) return cached;
        if (req.mode === "navigate") {
          const shell = await cache.match("/");
          if (shell) return shell;
        }
        throw new Error("offline and uncached: " + url.pathname);
      }
    }),
  );
});
