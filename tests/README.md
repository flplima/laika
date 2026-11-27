# tests

The end-to-end suite: the whole stack, in a real browser. Every other suite in
the repo tests one layer against fakes:

| Suite | What it fakes |
| --- | --- |
| `packages/server/**/*.test.ts` | HTTP: the services are called directly |
| `packages/client/client-core/**` | the server, behind fake Effect services |
| `packages/client-web/src/__tests__` | the server, and the browser (jsdom) |
| `packages/client-mobile/src/__tests__` | the server, and the iOS native bridge |

This one fakes only the model (`AI_PROVIDER=fake`). It boots the real server
and the real web client on throwaway ports with a throwaway database, opens a
real Chromium, types into the real composer, and waits for the reply to come
back down a real `text/event-stream`.

```bash
npm run test:e2e                         # the whole suite
npm run test:e2e -- web-chat             # one file (a path pattern)
E2E_VERBOSE=1 npm run test:e2e           # tail the servers' output and page errors
E2E_TIMEOUT_SCALE=3 npm run test:e2e     # more headroom on a busy machine
```

It is not part of `npm test`, because a full run boots a server and a headless
browser. It runs on Vitest ([`vitest.config.ts`](./vitest.config.ts)) with
puppeteer.

## what's here

```
harness/stack.ts       boots and tears down the real stack (ports, temp DBs, waits)
harness/api.ts         POST /api/events and read the SSE stream, by hand
harness/browser.ts     puppeteer, plus a waitForText that says what WAS on screen
api-chat.e2e.test.ts   the wire protocol, no browser
web-chat.e2e.test.ts   @laika/client-web at the origin root
vitest.config.ts       one file at a time, timeouts per file
tsconfig.json          for the editor; separate from every package
```
