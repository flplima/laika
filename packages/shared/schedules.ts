/**
 * Schedules as the server and the app's Cron page exchange them
 * (`/api/schedules`; server: packages/core/skills/schedules.service.ts).
 *
 * Two kinds:
 *  - `skill`: a skill's `onSchedule` trigger. Code: pausable, not editable or
 *    deletable.
 *  - `custom`: made on the Cron page. On some weekdays at a time, it sends its
 *    prompt to Laika as a `system` message, which routes like one you typed.
 */
export interface ScheduleView {
  /** `skill.handler` for a skill's schedule; a UUID for a custom one. */
  readonly id: string;
  readonly source: "skill" | "custom";
  /** Skill schedules only. */
  readonly skill: string | null;
  readonly handler: string | null;
  readonly emoji: string | null;
  readonly description: string | null;
  readonly cron: string;
  readonly timezone: string;
  /** The schedule in words: "Every minute", "Weekdays at 07:30". */
  readonly when: string;
  /** Next run, epoch ms; null while paused. */
  readonly nextRunAt: number | null;
  readonly paused: boolean;
  /** Custom schedules only. */
  readonly deletable: boolean;
  /** Custom schedules only: 0 = Sunday … 6 = Saturday. */
  readonly days: number[] | null;
  /** Custom schedules only: "HH:MM". */
  readonly time: string | null;
  /** Custom schedules only. */
  readonly prompt: string | null;
}

/** What the Cron page's sheet submits to create or edit a schedule. */
export interface CustomScheduleInput {
  readonly days: number[];
  readonly time: string;
  readonly prompt: string;
}

export const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
export const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
export const MAX_PROMPT_LENGTH = 2000;

/** The input, normalised (days sorted and unique, prompt trimmed), or why not. */
export function validateScheduleInput(
  body: unknown,
): { ok: true; value: CustomScheduleInput } | { ok: false; error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const days = Array.isArray(b.days) ? b.days : null;
  if (!days || days.length === 0) return { ok: false, error: "Pick at least one day." };
  if (!days.every((d) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6))
    return { ok: false, error: "Days are 0 (Sunday) to 6 (Saturday)." };
  if (typeof b.time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(b.time))
    return { ok: false, error: "Time must be HH:MM, 24-hour." };
  const prompt = typeof b.prompt === "string" ? b.prompt.trim() : "";
  if (!prompt) return { ok: false, error: "Write the instructions." };
  if (prompt.length > MAX_PROMPT_LENGTH)
    return { ok: false, error: `Instructions are limited to ${MAX_PROMPT_LENGTH} characters.` };
  const unique = Array.from(new Set(days as number[])).sort((x, y) => x - y);
  return { ok: true, value: { days: unique, time: b.time, prompt } };
}

/** The cron expression for a custom schedule. */
export function customCron(days: readonly number[], time: string): string {
  const [hour, minute] = time.split(":").map(Number);
  const dow = days.length === 7 ? "*" : [...days].sort((x, y) => x - y).join(",");
  return `${minute} ${hour} * * ${dow}`;
}
