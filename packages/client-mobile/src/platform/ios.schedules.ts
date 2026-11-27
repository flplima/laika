import type { CustomScheduleInput, ScheduleView } from '@laika/shared/schedules';

/**
 * The Cron page's calls to /api/schedules. Plain `fetch`: on the device the
 * native shell signs it (platform/auth.ts), like every other API call.
 */

// A function declaration, not a generic arrow, so TSX parsers do not treat `<T>(` as JSX.
async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

export async function listSchedules(apiBase: string): Promise<ScheduleView[]> {
  const body = await json<{ schedules: ScheduleView[] }>(
    await fetch(`${apiBase}/schedules`),
  );
  return body.schedules;
}

export async function setSchedulePaused(
  apiBase: string,
  id: string,
  paused: boolean,
): Promise<ScheduleView> {
  const body = await json<{ schedule: ScheduleView }>(
    await fetch(`${apiBase}/schedules/${encodeURIComponent(id)}/pause`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused }),
    }),
  );
  return body.schedule;
}

export async function deleteSchedule(apiBase: string, id: string): Promise<void> {
  const res = await fetch(`${apiBase}/schedules/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

/** Create (no id) or replace (id) a custom schedule. */
export async function saveSchedule(
  apiBase: string,
  input: CustomScheduleInput,
  id?: string,
): Promise<ScheduleView> {
  const res = await fetch(
    id ? `${apiBase}/schedules/${encodeURIComponent(id)}` : `${apiBase}/schedules`,
    {
      method: id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
  if (res.status === 400) {
    const body = (await res.json()) as { message?: string };
    throw new Error(body.message ?? 'Invalid schedule');
  }
  const body = await json<{ schedule: ScheduleView }>(res);
  return body.schedule;
}

/** Run a custom schedule now: its prompt goes to the chat. */
export async function runSchedule(apiBase: string, id: string): Promise<void> {
  const res = await fetch(`${apiBase}/schedules/${encodeURIComponent(id)}/run`, {
    method: 'POST',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}
