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

test('the composer reports its focus; focused, the Add button goes and the menu stays', async () => {
  const app = await boot('empty');
  const composer = () => {
    const footer = screenOf(app.getRoot()).footer;
    if (footer._tag !== 'AttributedComposer') throw new Error('no composer');
    return footer;
  };
  expect(composer().focused).toBe(false);
  expect(composer().showSend).toBe(false);
  expect(composer().voice).toBeNull();
  expect(screenOf(app.getRoot()).addButton?._tag).toBe('AddButton');

  expect(app.dispatchTap(composer().onFocusHandlerId)).toBe(true);
  expect(composer().focused).toBe(true);
  expect(screenOf(app.getRoot()).addButton).toBeNull();
  // The drawer's button is at the top: the focus does not hide it.
  expect(screenOf(app.getRoot()).menuButton?._tag).toBe('MenuButton');

  expect(app.dispatchTap(composer().onBlurHandlerId)).toBe(true);
  expect(composer().focused).toBe(false);
  expect(screenOf(app.getRoot()).addButton).not.toBeNull();
  expect(app.tapByLabel('Add')).toBe(true);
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
    'Settings',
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

test('the drawer shows the plugins\' panels; a row with text sends it and closes the drawer', async () => {
  handle = await mountScenario({
    ...SCENARIOS_BY_ID['empty']!,
    sidebar: {
      panels: [
        {
          plugin: 'builds',
          title: 'Builds',
          rows: [
            { id: 'web', title: 'web', detail: 'running', dot: 'running', send: 'show web' },
            { id: 'docs', title: 'docs', detail: 'queued', dot: 'waiting' },
          ],
        },
      ],
    },
  });
  runtime = await mountIosApp();
  const app = runtime;
  await vi.waitFor(() => expect(app.isConnected()).toBe(true));
  expect(app.tapByLabel('Threads')).toBe(true);
  await vi.waitFor(() => {
    const sidebar = screenOf(app.getRoot()).sidebar;
    if (sidebar?._tag !== 'Sidebar') throw new Error('no drawer');
    expect(sidebar.sections.map((s) => s.title)).toEqual([null, 'Builds', 'Settings']);
  });
  const sidebar = screenOf(app.getRoot()).sidebar;
  if (sidebar?._tag !== 'Sidebar') throw new Error('no drawer');
  const [web, docs] = sidebar.sections[1]!.rows;
  expect(docs!.dot).toBe('call');
  expect(docs!.onSelectHandlerId).toBeNull();
  expect(app.getScreenText()).toMatch(/Builds\nweb\nrunning/);
  expect(app.dispatchTap(web!.onSelectHandlerId!)).toBe(true);
  expect(screenOf(app.getRoot()).sidebar).toBeNull();
  await vi.waitFor(() => expect(handle!.posted).toHaveLength(1));
  expect(handle!.posted[0]!.data).toMatchObject({ content: 'show web' });
});

test('the drawer\'s Approvals row opens the sheet; Remove sends the DELETE and the rule goes', async () => {
  handle = await mountScenario({
    ...SCENARIOS_BY_ID['empty']!,
    approvals: {
      rules: [
        { ruleId: 'r1', toolId: 'notes__delete_note', title: 'Delete a note', owner: 'notes', setBy: 'a0', setAt: 1 },
      ],
      actions: [
        {
          id: 'a2',
          title: 'Delete a note',
          owner: 'notes',
          status: 'finished',
          outcome: 'ok',
          decidedBy: 'rule',
          shownArgs: { id: '2' },
          requestedAt: 1,
        },
      ],
    },
  });
  runtime = await mountIosApp();
  const app = runtime;
  await vi.waitFor(() => expect(app.isConnected()).toBe(true));
  expect(app.tapByLabel('Threads')).toBe(true);
  await vi.waitFor(() => expect(app.getScreenText()).toMatch(/Approvals\n1 always allowed/));
  expect(app.tapByLabel('Approvals')).toBe(true);
  const sheetOf = () => {
    const sheet = screenOf(app.getRoot()).threadSheet;
    if (sheet?._tag !== 'ThreadSheet') throw new Error('no sheet');
    return sheet;
  };
  await vi.waitFor(() => expect(sheetOf().items.some((i) => i._tag === 'Card')).toBe(true));
  expect(screenOf(app.getRoot()).sidebar).toBeNull();
  expect(sheetOf().title).toBe('Approvals');
  expect(sheetOf().icon).toBe('🔐');
  expect(sheetOf().hasComposer).toBe(false);
  const cards = sheetOf().items.filter((i) => i._tag === 'Card');
  expect(cards.map((c) => (c._tag === 'Card' ? c.status : null))).toEqual([
    expect.stringMatching(/^always allowed since /),
    expect.stringMatching(/^ran under a rule · /),
  ]);
  const rule = cards[0]!;
  if (rule._tag !== 'Card') throw new Error('no card');
  expect(app.dispatchTap(rule.buttons[0]!.onPressHandlerId)).toBe(true);
  await vi.waitFor(() => expect(handle!.removedRules).toEqual(['r1']));
  await vi.waitFor(() =>
    expect(sheetOf().items.filter((i) => i._tag === 'Card')).toHaveLength(1),
  );
  expect(app.tapByLabel('Remove')).toBe(false);
});
