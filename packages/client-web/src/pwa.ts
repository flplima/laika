/**
 * Service-worker registration — the entry point for `public/sw.js`.
 *
 * Registered in **development too**, not just in production builds. The usual
 * reason to gate it on `import.meta.env.PROD` is that a caching worker fights
 * Vite's HMR; `sw.js` sidesteps that by passing every dev-only URL straight
 * through, and gating it would cost the thing this repo actually wants from a
 * PWA in dev — `npm start` serves the app over real HTTPS at
 * https://laika.dev.local, so with a worker registered you can install it on a
 * phone on the LAN and try the standalone layout without deploying.
 *
 * There is deliberately no update prompt and no auto-reload. Navigations are
 * network-first, so every launch of the installed app already fetches the live
 * index.html; a tab left open for a week is stale for exactly the same reason
 * any open tab is, and reloading it out from under whoever is typing would be
 * a worse trade than the staleness.
 */
export const registerServiceWorker = (): void => {
  if (!("serviceWorker" in navigator)) return;

  // After `load`, so registration never competes with the first render for
  // bandwidth on a cold visit.
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(
      // A failed registration costs offline support and installability, and
      // nothing else — the app runs fine uncontrolled, so this is a warning
      // rather than something to surface in the UI.
      (error: unknown) => {
        console.warn("[pwa] service worker registration failed", error);
      },
    );
  });
};
