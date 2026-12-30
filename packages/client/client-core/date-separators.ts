/**
 * The date separators of the transcript: one before the first entry of each
 * calendar day, in the device's time zone, saying the day and the time of
 * that entry (`Yesterday 08:49`). Pure: the caller passes the clock.
 */

import { clockTime } from "./thread-followups";

const DAY_MS = 24 * 60 * 60 * 1000;

const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** Midnight of the local day `ms` falls on. */
const startOfDay = (ms: number): number => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};

/** `2026-12-30`, the local day: equal for two times on the same day. */
export const dayKey = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
};

/**
 * `Today`, `Yesterday`, the weekday for the five days before that, then
 * `Dec 12`, with the year when it is not this one.
 */
export const dayName = (at: number, now: number): string => {
  // Rounded: a day with a daylight-saving change is 23 or 25 hours long.
  const daysAgo = Math.round((startOfDay(now) - startOfDay(at)) / DAY_MS);
  if (daysAgo === 0) return "Today";
  if (daysAgo === 1) return "Yesterday";
  const d = new Date(at);
  if (daysAgo > 1 && daysAgo < 7) return WEEKDAYS[d.getDay()]!;
  const date = `${MONTHS[d.getMonth()]!} ${d.getDate()}`;
  return d.getFullYear() === new Date(now).getFullYear()
    ? date
    : `${date}, ${d.getFullYear()}`;
};

/** `Yesterday 08:49`: the day, and the time of its first entry. */
export const dateSeparatorLabel = (at: number, now: number): string =>
  `${dayName(at, now)} ${clockTime(at)}`;

export interface DateSeparator {
  /** Stable for the day, so a row keeps its identity as entries arrive. */
  readonly id: string;
  readonly label: string;
}

/**
 * For each entry, the separator that goes before it, or null: the first
 * entry of each day gets one. An entry without a time (null, NaN) gets
 * none and does not start a day.
 */
export const dateSeparators = (
  times: ReadonlyArray<number | null>,
  now: number,
): ReadonlyArray<DateSeparator | null> => {
  let day: string | null = null;
  return times.map((at) => {
    if (at === null || !Number.isFinite(at)) return null;
    const key = dayKey(at);
    if (key === day) return null;
    day = key;
    return { id: `day-${key}`, label: dateSeparatorLabel(at, now) };
  });
};
