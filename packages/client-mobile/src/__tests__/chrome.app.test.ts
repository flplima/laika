// The chat's chrome through the iOS runtime (iPhone and macOS): the
// composer's focus, the menu button and the threads drawer, as the node
// tree Swift draws and the taps it sends back.
import { afterEach, expect, test, vi } from 'vitest';

import type { IosNativeRuntimeHandle } from '@laika/client/view/chat.ios-runtime';
import type { IosNativeNode } from '@laika/client/view/chat.ios-binding';
import { SCENARIOS_BY_ID } from '@laika/client/client-core/scenarios';
import { mountIosApp } from '../mobile.app.js';
import {
  mountScenario,
  type ScenarioHandle,
} from '../testing/mount-scenario.js';

let handle: ScenarioHandle | null = null;
let runtime: IosNativeRuntimeHandle | null = null;

const boot = async (id: string) => {
  handle = await mountScenario(SCENARIOS_BY_ID[id]!);
  runtime = await mountIosApp();
  await vi.waitFor(() => expect(runtime!.isConnected()).toBe(true));
  return runtime;
};

afterEach(() => {
  runtime?.dispose();
  runtime = null;
  handle?.restore();
  handle = null;
});

const screenOf = (root: IosNativeNode) => {
  if (root._tag !== 'Screen') throw new Error('not a screen');
  return root;
};

test('the composer reports its focus; focused, the menu button goes', async () => {
  const app = await boot('empty');
  const composer = () => {
    const footer = screenOf(app.getRoot()).footer;
    if (footer._tag !== 'AttributedComposer') throw new Error('no composer');
    return footer;
  };
  expect(composer().focused).toBe(false);
  expect(composer().showSend).toBe(false);
  expect(composer().voice).toBeNull();
  expect(screenOf(app.getRoot()).menuButton?._tag).toBe('MenuButton');

  expect(app.dispatchTap(composer().onFocusHandlerId)).toBe(true);
  expect(composer().focused).toBe(true);
  expect(screenOf(app.getRoot()).menuButton).toBeNull();

  expect(app.dispatchTap(composer().onBlurHandlerId)).toBe(true);
  expect(composer().focused).toBe(false);
  expect(screenOf(app.getRoot()).menuButton).not.toBeNull();
});

test('the menu opens the drawer; a row opens its thread, the scrim closes it', async () => {
  const app = await boot('threads-parallel');
  await vi.waitFor(() => {
    const menu = screenOf(app.getRoot()).menuButton;
    expect(menu?._tag === 'MenuButton' && menu.badge).toBe(true);
  });
  expect(app.tapByLabel('Threads')).toBe(true);
  const sidebar = screenOf(app.getRoot()).sidebar;
  if (sidebar?._tag !== 'Sidebar') throw new Error('no drawer');
  expect(sidebar.sections.map((s) => s.title)).toEqual([
    null,
    'Active',
    'Ended',
  ]);
  expect(app.getScreenText()).toMatch(/Laika\nmain conversation\nActive/);

  expect(app.tapByLabel('Close threads')).toBe(true);
  expect(screenOf(app.getRoot()).sidebar).toBeNull();

  expect(app.tapByLabel('Threads')).toBe(true);
  const row = screenOf(app.getRoot()).sidebar;
  if (row?._tag !== 'Sidebar') throw new Error('no drawer');
  const plan = row.sections[1]!.rows.find((r) => r.title.startsWith('#plan'))!;
  expect(app.tapByLabel(plan.title)).toBe(true);
  expect(screenOf(app.getRoot()).sidebar).toBeNull();
  expect(screenOf(app.getRoot()).threadSheet?._tag).toBe('ThreadSheet');
});
