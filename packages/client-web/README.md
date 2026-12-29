# @laika/client-web

The browser client: one chat pane, served at the origin root (`https://laika.dev.local/` in dev, `PUBLIC_URL` in prod). It runs the same app machine and draws the same `viewChat` as the iOS app, both from [`@laika/client`](../client/README.md), so the two behave alike. This package only adds the web shell: the page, the React root, the stylesheet, the PWA files and the platform seam.

## structure

```
index.html             the page; carries the manifest link (see "installable")
public/                served verbatim in dev, copied to dist/ by the build
  manifest.webmanifest the PWA manifest
  sw.js                the service worker
  icons/               generated from the iOS app icon
  fonts/               Paper Mono
src/
  web.main.ts          mounts the app
  web.app.ts           starts the app actor and mounts the React root (react-dom/client)
  pwa.ts               registers sw.js
  index.css            the whole stylesheet, colours only via var(--laika-*)
  chat/
    web-chat.platform.ts  the platform seam: client id, message store, the Effect Layers
  call/
    web-call-audio.layer.ts  a voice call: microphone, playback, wake lock, its socket
    pcm-capture.worklet.js   the microphone as 16 kHz PCM16, on the audio thread
  testing/
    mount-scenario.ts  installs a fake server behind the real app
  __tests__/
    scenarios.test.tsx      integration tests over the shared scenarios
    journey.model.test.tsx  model-based tests walking all 12 edges of journey.machine.ts
    catch-up.window.test.tsx  long catch-ups render in a bounded message window
    call.view.test.tsx      a voice call in the app, over a scripted one
    web-call-audio.layer.test.ts  the call's audio and socket, over fake Web Audio
    pwa.test.ts             the manifest, its icons, and the theme colour
```

## stack

- `react@19.3.1` + `react-dom@19.3.1`: draws the shared view (`chat.react-binding.ts`). React owns no state: no `useState`, no reducers.
- `xstate@6.0.0-beta.3` + `@xstate/effect@1.0.0-beta.2`: the app actor from `@laika/client/client-core`, the only state runtime.
- `effect@4.1.0`: every side effect (SSE stream, HTTP POSTs, draft classification), through the services in `@laika/client/client-core/services/`, wired in `src/chat/web-chat.platform.ts`.
- `vite@^6.0.7` with `@vitejs/plugin-react@5.2.0`, `typescript@^5.9.3`.
- Plain CSS over the shared tokens. No Tailwind, no PostCSS.
- Tests: `vitest@^3.2.7` + `jsdom@^27.4.0` + Testing Library, `fast-check@4.9.0`.

The root `eslint.config.mjs` keeps the three apart (pinned by `packages/shared/statecharts/architecture.test.ts`).

## how react draws the actor

- **One root, no state.** `mountWebApp` starts the actor (`startAppHost`),
  creates a `react-dom/client` root and renders `WebApp`, whose only hooks are
  `useChatView(host, …)` and, for a voice call, `useCallView(call)`. The first frame is drawn with `flushSync`, so the DOM
  is there when `mountWebApp` returns; `unmount()` unmounts the root and stops
  the actor.
- **Actor snapshots: one render per animation frame.** A catch-up makes the
  actor take a snapshot per server event; the store behind `useChatView`
  (`createModelStore`) coalesces them to the next `requestAnimationFrame`
  and computes `model()` once per frame.
- **User input: rendered in the same event.** A Msg from the view goes to
  `host.send(msg, { userInput: true })`, which applies it to `model()` at
  once, and React re-renders before the browser paints. The composer is a
  controlled `<textarea>`, and that is what keeps its caret where it was.
- **A card's field is the DOM's.** The generic card (`UiBuilder.card`, see
  [`@laika/client`](../client/README.md#one-card-made-of-parts)) has an
  uncontrolled `<input>`: the form's submit reads it and sends
  `SubmittedCardInput`, so no keystroke goes through the machine. Its
  styles are the `.card*` rules in `src/index.css`.
- **Keys.** Bubbles are keyed by message id and the intent options by id;
  every other child list is passed spread, so React never sees an unkeyed
  array.
- **Web-only behaviour stays in `web.app.ts`**: scrolling near the top asks
  for older messages, and pressing and holding the intent button opens the
  rail. Both are DOM listeners on the page, not React state.
- **No JSX.** The binding and the glue call `createElement`, so they stay
  `.ts` files under the repo's filename rules. `@vitejs/plugin-react` is in
  `vite.config.ts` for Fast Refresh under `npm run dev:web`; under `npm
start` the server's inline Vite config has no plugins, which works because
  there is no JSX to transform (a change reloads the page instead).

## the intention chip lives on the input

The composer marks up the draft itself (`what's the [weather 🌦️] in my town?`)
rather than showing a rail of `plugin · handler` chips above it. The server says
_which characters_ routed the message (see the server README,
[the intention chip is drawn on the composer](../server/README.md#the-intention-chip-is-drawn-on-the-composer));
this package decides how to paint them.

A `<textarea>` cannot contain markup, so the highlight is a **mirror**: a div
holding the same characters with the same metrics, sitting exactly behind the
box, its text transparent so what you read is still the real textarea. Only the
pill and the emoji are painted. Two rules keep the layers in lockstep, and
breaking either is how a mirror ends up half a character off:

- **Nothing in the mirror may affect layout.** The pill's padding is a
  `box-shadow` spread and the emoji is absolutely positioned, because inline
  padding and an inline emoji would each push the following text sideways in the
  mirror and not in the textarea.
- **Every metric that decides where a glyph lands is set once**, in
  `.composer__typography`, which both elements carry. `line-height` is spelled
  out rather than left at `normal` precisely because `normal` is the browser's
  business and a textarea and a div may resolve it differently.

The emoji also needs to paint _above_ the textarea, so the mirror sets no
`z-index`: it must not open a stacking context, or the badge would be drawn
under the characters it sits beside.

The old rail is still there, as the fallback: it returns when nothing matched
confidently, when an override is in force (a decision has to stay visible until
it is sent), or when the user asks for it with the `⋯` button. Overriding
deliberately **clears** the highlight. An override was not decided by the
words, so leaving them lit would be a lie about why the message is going where
it is going.

The iOS app uses a native `UITextView` with no way to put a highlight behind
its glyphs. It shows the same finding in the one place it can: the auto chip's
label becomes `weather 🌦️` instead of `weather · current`, via the shared
`matchedLabel`.

## tests

Tests run the **real** `web.app.ts`, the real state machine and the real
`client-core`. The only thing faked is the platform seam. `web-chat.platform.ts` exposes
`setPlatformOptionsForTesting`, exactly as `packages/client-mobile/src/state/mobile-chat.platform.ts`
does, and `src/testing/mount-scenario.ts` uses it to install an in-memory store,
a scripted SSE stream and a stubbed `fetch` (which can also play
`/api/servers` and each server's `/api/health`: `mountScenario(…, { servers })`,
used by `src/__tests__/servers.directory.test.tsx`).

The scenarios themselves live in **`@laika/client/client-core/scenarios`** and
are shared with the iOS client (`packages/client-mobile`).

```bash
npm run test:web        # vitest + jsdom
```

For the whole stack against a real server and a real browser, see
[`tests/`](../../tests/README.md) at the repo root.

## voice calls

The machine, the view and the session rules (reconnect, resume, drain) are
shared ([`@laika/client`](../client/README.md#voice-calls)); this package adds
the browser's driver, its socket and audio, in `src/call/web-call-audio.layer.ts`.

- **HTTPS only.** Browsers hide the microphone from insecure origins
  (`localhost` aside); there the Call button does not show.
- **The worklet is plain JavaScript**, imported with `?url&no-inline`: Vite
  serves it as is in dev and emits it as a hashed asset in the build. It
  cannot import anything.
- **Two AudioContexts.** Playback's opens inside the tap, or the browser keeps
  it silent. The microphone's opens once the microphone is on, because that can
  change the device's rate.
- **Playback is scheduled on the audio clock**, each chunk where the last one
  ends. `interrupted` stops every scheduled chunk at once.
- **A dropped socket is replaced** without touching the microphone or the
  AudioContexts; scheduled playback is flushed. Each try has 5 s to get an
  answer, because a socket on a dead network can hang without closing.
- **Everything is released** on End, on failure, on unmount and on `pagehide`:
  microphone, contexts, socket, screen wake lock.
- **The driver says when Laika's audio plays** (the first chunk after a
  silence, and when none is left) and gives the levels on demand: the
  microphone's from the worklet's chunks, Laika's from an `AnalyserNode` that
  playback passes through. The call screen's canvas
  (`@laika/client/react/call-figure.canvas.ts`) reads them each frame. Its
  styles are in `src/call/call-screen.css`.

## installable (PWA)

The app installs to a phone's home screen or a desktop dock, and once installed
it boots with no network at all: the shell comes back, and the connection
status honestly says it can't reach the backend. Three things make that true,
and all three live in `public/`, which Vite serves verbatim in dev and copies
into `dist/` at build time:

| File                   | What it does                                                                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `manifest.webmanifest` | name, icons, `display: standalone`, and a `start_url`/`scope` of `/` (this app owns the origin root in **both** environments)               |
| `sw.js`                | the service worker: network-first for navigations, cache-first for `/assets/*`, pass-through for everything else                            |
| `icons/`               | generated from the iOS app icon (`packages/client-mobile/ios/.../icon-1024.png`), so the installed web app and the native app are one Laika |

`src/pwa.ts` registers the worker, **in development too**, not only in
production builds. `npm start` already serves this app over real HTTPS at
`https://laika.dev.local`, so with a worker registered you can install it on a
phone on the LAN and try the standalone layout without deploying anything. The
usual reason to gate registration on `import.meta.env.PROD` is that a caching
worker fights HMR; `sw.js` avoids that by passing every dev-only URL straight
through, which is verified by editing a stylesheet with the worker active.

### why the worker is hand-written and not `vite-plugin-pwa`

Under `npm start` this package is **not** run by its own `vite.config.ts`:
core embeds it as Vite middleware with an inline config
(`packages/server/http/web-app.dev.ts`). A build-time plugin would have to be
declared in both places and would still only take effect in one of them. A file
in `public/` is byte-identical in dev and prod and needs no config at all.

What that costs is a build id: nothing stamps one into `sw.js`, so it cannot
version its own caches. It doesn't need to. Navigations are network-first, so
online you always get the live `index.html`; `/assets/*` URLs are
content-hashed, so a cache hit is correct forever. The one thing that would
otherwise rot is the asset cache accumulating a fresh set of hashed entries per
deploy, so the shell fetch compares the `index.html` it just received against
the cached one and drops the entire asset cache when they differ. A changed
shell means a new build, and every asset the old one referenced is by
definition unreachable.

### what it must never touch

`/api/*` (`/api/events` is an SSE stream and the POSTs are writes), plus
`/robot`, `/public` and Vite's dev-only module URLs. The list is `FOREIGN_PREFIXES` in `sw.js`.
Caching another app's bundle from here would reproduce exactly the silent
black-screen failure `bin/smoke` exists to catch.

That is also why `bin/smoke` checks the manifest and the worker by **body**
rather than by size: this app holds the catch-all, so a missing
`/manifest.webmanifest` answers a perfectly healthy 200, containing
`index.html`.

### the auth proxy, and the one attribute that makes it work

In production the whole origin should sit behind an auth proxy (OAuth2 Proxy,
for example), and **a manifest link is fetched without credentials by default,
same-origin included**. So a plain
`<link rel="manifest" href="/manifest.webmanifest">` goes out cookieless, the
proxy answers with a 302 to its login page, Chrome ends up with nothing it can
parse, and it silently stops offering "Install". Everything else about the app
keeps working perfectly, which is what makes this hard to spot: there is no
console error and no failed request in the network tab worth noticing.

`index.html` therefore carries `crossorigin="use-credentials"` on that link, and
`pwa.test.ts` pins it. Do not remove it. The symptom of removing it appears only
in production, only behind the proxy, and only as an _absence_.

If "Install" ever goes missing again, ask Chrome rather than guessing. Its own
verdict is one CDP call, and it enumerates every unmet criterion:

```
Page.getAppManifest        → errors[] and the raw bytes it actually received
Page.getInstallabilityErrors → installabilityErrors[], empty when installable
```

### trying it for real

`pwa.test.ts` covers only the static half (the manifest's fields, that every
icon it names exists, that the theme colour still matches
`--laika-background`). jsdom has no service worker, so the worker itself is
checked by running the built app:

```bash
npm run build:web
cd packages/server && NODE_ENV=production WEB_DIST_DIR=../client-web/dist PORT=5399 npx tsx core.main.ts
# open http://localhost:5399 (localhost counts as a secure context, so the
# worker registers). Then kill the server and reload: the app still boots.
```

## styling

The palette lives in **`@laika/client/design/tokens.css`**, imported at the top
of `src/index.css`. It declares its custom properties under `:root`. The iOS
and macOS apps get the same colours from `DesignTokens.swift`, generated from
that file (`npm run gen:swift`).

Styles are hand-written CSS in `src/index.css`, using BEM-ish class names
(`.chat__scroll`, `.bubble--mine`) and reading colour only through
`var(--laika-*)`. Never write a raw hex in this package. The palette has one
home, and a literal here is how the clients start to drift.

Where a colour needs transparency, use `color-mix(in srgb, var(--laika-line)
60%, transparent)` rather than a hand-converted `rgba()`, so a palette change
still reaches the rule.

Only the tokens are shared with the native apps, never a stylesheet: SwiftUI
reads no CSS. That's why `tokens.css` is nothing but custom properties and
`@font-face` rules. `src/index.css` also carries a small reset (box-sizing,
body margin, `font: inherit` on form controls).

## local decisions worth knowing

- **Messages are not persisted.** `src/chat/web-chat.platform.ts` uses an in-memory store
  _and_ a cursor that always reports `null`, so every load does a full replay
  from the server. The two go together: persisting the cursor without the
  messages would open an empty chat and then ask the server only for what
  happened since. Swap both at once (IndexedDB + a localStorage cursor) when
  replay gets slow.
- **`fetch("/api/…")` is relative on purpose.** Under the unified origin there
  is no host to configure and nothing to rebuild between environments.
- **Several servers come from the server that served the page.** The app
  starts on `/api`, then asks `GET /api/servers` (the server's `LAIKA_SERVERS`).
  Two or more origins there become its ordered list: it uses the
  highest-priority one that answers `/api/health` (cross-origin; the server
  sends the CORS headers), staying on `/api` when that is the page's own
  server, and names the node in the chat. An empty list, or a server without
  the route, keeps today's single server. See the server directory in
  [`@laika/client`](../client/README.md#several-servers).
- **No router.** There is one view. Add routing when there is a second.

## commands

```bash
npm start            # the whole stack; core serves this app at / as in-process Vite middleware
npm run dev:web      # this app alone on :3400, proxying /api to LAIKA_URL
npm run build:web    # → packages/client-web/dist (base "/")
npm run test:web     # vitest + jsdom, against the shared scenarios
```
