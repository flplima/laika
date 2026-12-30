// A thread that waits for a background job, through the iOS binding: the
// real app over the fake server. Its `ThreadCard` node stays `running`
// with ✕, its meta says `⏳ <job title> · <last line>`, the sheet's
// running indicator says the same, and the job's end puts it back.
import { afterEach, expect, test, vi } from 'vitest';

import type { IosNativeRuntimeHandle } from '@laika/client/view/chat.ios-runtime';
import type { IosNativeNode } from '@laika/client/view/chat.ios-binding';
import {
  SCENARIOS_BY_ID,
  liveMessage,
  type WireEvent,
} from '@laika/client/client-core/scenarios';
import { mountIosApp } from '../mobile.app.js';
import {
  mountScenario,
  type ScenarioHandle,
} from '../testing/mount-scenario.js';

let handle: ScenarioHandle | null = null;
let runtime: IosNativeRuntimeHandle | null = null;

afterEach(() => {
  runtime?.dispose();
  runtime = null;
  handle?.restore();
  handle = null;
});

const threadEvent = (type: string, data: Record<string, unknown>): WireEvent =>
  ({ ...liveMessage({ content: '', role: 'assistant' }), type, data }) as WireEvent;

const threadCardOf = (root: IosNativeNode) => {
  const items =
    root._tag === 'Screen' && root.transcript._tag === 'Transcript'
      ? root.transcript.items
      : [];
  const card = items.find((n) => n._tag === 'ThreadCard');
  return card?._tag === 'ThreadCard' ? card : null;
};

test('a thread waiting for a job: the card and sheet show it, then it runs again', async () => {
  const start = threadEvent('ThreadStartedEvent', {
    title: 'Render the video',
    name: 'render',
    goal: 'Render the video',
  });
  const threadId = start.id;
  handle = await mountScenario({
    ...SCENARIOS_BY_ID['empty']!,
    replay: () => [
      start,
      threadEvent('ThreadStepEvent', {
        threadId,
        index: 0,
        toolCalls: [{ name: 'start_job', args: {}, result: '{}' }],
      }),
    ],
  });
  const app = (runtime = await mountIosApp());
  await vi.waitFor(() =>
    expect(threadCardOf(app.getRoot())).toMatchObject({ meta: '1 step · start_job' }),
  );

  const jobId = 'job-1';
  handle.push(
    threadEvent('ThreadJobAwaitedEvent', {
      threadId,
      run: 0,
      jobId,
      handoff: '',
      title: 'Render 4K',
      line: 'frame 1/300',
    }),
  );
  await vi.waitFor(() =>
    expect(threadCardOf(app.getRoot())).toMatchObject({
      status: 'running',
      meta: '⏳ Render 4K · frame 1/300',
    }),
  );
  expect(threadCardOf(app.getRoot())!.onCancelHandlerId).not.toBeNull();

  handle.push(threadEvent('ThreadJobProgressEvent', { threadId, jobId, line: 'frame 120/300' }));
  await vi.waitFor(() =>
    expect(threadCardOf(app.getRoot())?.meta).toBe('⏳ Render 4K · frame 120/300'),
  );

  expect(app.dispatchTap(threadCardOf(app.getRoot())!.onOpenHandlerId)).toBe(true);
  await vi.waitFor(() => {
    const root = app.getRoot();
    const sheet = root._tag === 'Screen' ? root.threadSheet : null;
    expect(sheet?._tag).toBe('ThreadSheet');
    if (sheet?._tag !== 'ThreadSheet') return;
    expect(sheet.meta).toBe('⏳ Render 4K · frame 120/300');
    expect(sheet.runningIndicator).toMatchObject({
      _tag: 'ThinkingIndicator',
      text: '⏳ Render 4K · frame 120/300',
    });
  });

  const result = threadEvent('ThreadMessageSentEvent', { threadId, content: 'ended: ok', jobId });
  handle.push(result);
  handle.push(threadEvent('ThreadResumedEvent', { threadId, run: 1, messageIds: [result.id] }));
  await vi.waitFor(() =>
    expect(threadCardOf(app.getRoot())?.meta).toBe('1 step · start_job'),
  );
});
