// Links to the app's own server open in the app's sheet, fetched by the app
// (signed natively on a device), not in the system browser, which would meet
// the auth proxy's login page. The real iOS runtime and node tree.
import { afterEach, expect, test, vi } from 'vitest';

import { SCENARIOS_BY_ID } from '@laika/client/client-core/scenarios';
import type { IosNativeRuntimeHandle } from '@laika/client/view/chat.ios-runtime';
import { mountIosApp } from '../mobile.app.js';
import { mountScenario, type ScenarioHandle } from '../testing/mount-scenario.js';

let handle: ScenarioHandle | null = null;
let app: IosNativeRuntimeHandle | null = null;
afterEach(() => {
  app?.dispose();
  app = null;
  handle?.restore();
  handle = null;
});

const mount = async (scenario: string) => {
  handle = await mountScenario(SCENARIOS_BY_ID[scenario]!);
  app = await mountIosApp();
  await vi.waitFor(() => expect(handle!.isStreamOpen()).toBe(true));
  const api = handle.openedUrls[0]!.replace(/\/events.*$/, '');
  return { app, api, origin: api.replace(/\/api$/, '') };
};

const sheetOf = (runtime: IosNativeRuntimeHandle) => {
  const root = runtime.getRoot();
  if (root._tag !== 'Screen') throw new Error('no screen');
  return root.modalSheet?._tag === 'ModalSheet' ? root.modalSheet : null;
};

test("a call card's transcript opens in the sheet, as turns", async () => {
  const { app } = await mount('call-ended');
  await vi.waitFor(() => expect(app.getScreenText()).toContain('🔗 Transcript'));
  expect(app.tapByLabel('🔗 Transcript')).toBe(true);
  await vi.waitFor(() => expect(sheetOf(app)?.status).toBe('loaded'));
  const sheet = sheetOf(app)!;
  expect(sheet.title).toBe('Transcript');
  expect(sheet.displayText).toContain('review');
  expect(sheet.displayText).toContain('8:32');
  expect(sheet.displayText).toContain('Laika: How did the week go?');
  expect(sheet.displayText).toContain('You: Shipped the release.');
  expect(sheet.displayText).not.toContain('"speaker"');
});

test('a transcript that is gone says so in one sentence', async () => {
  const { app } = await mount('call-ended');
  const fake = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) =>
    String(input).includes('/api/assets/')
      ? new Response('Not found', { status: 404 })
      : fake(input as RequestInfo, init)) as typeof fetch;
  await vi.waitFor(() => expect(app.tapByLabel('🔗 Transcript')).toBe(true));
  await vi.waitFor(() => expect(sheetOf(app)?.status).toBe('error'));
  expect(sheetOf(app)!.error).toBe('This is no longer on the server.');
});

test('an absolute link to the server opens in the sheet; one to another site does not', async () => {
  const { app, origin } = await mount('attachments');
  expect(app.openLink(`${origin}/api/assets/review-tmuxy.md`)).toBe(true);
  await vi.waitFor(() => expect(sheetOf(app)?.status).toBe('loaded'));
  expect(sheetOf(app)!.title).toBe('review-tmuxy.md');
  expect(sheetOf(app)!.displayText).toContain('Review — tmuxy');

  expect(app.openLink('https://ci.example.com')).toBe(false);
  expect(app.openLink(`${origin}/api/assets/photo.png`)).toBe(false);
  expect(app.openLink(`${origin}/`)).toBe(false);
});

test('Swift reaches it as __laikaOpenLink', async () => {
  const { origin } = await mount('attachments');
  const open = (globalThis as { __laikaOpenLink?: (u: string, t: string | null) => boolean })
    .__laikaOpenLink!;
  expect(open('https://ci.example.com', null)).toBe(false);
  expect(open(`${origin}/api/assets/review-tmuxy.md`, 'Review')).toBe(true);
});
