import { CallEndedEvent } from "@laika/shared/events";

/**
 * How long a call's transcript stays on disk (`CALL_TRANSCRIPT_DAYS`). Pure
 * rules; the sweep that applies them is `calls.retention.service.ts`.
 */

export const DAY_MS = 24 * 60 * 60 * 1000;

/** A positive whole number of days, or null (keep forever) for anything else. */
export const parseRetentionDays = (raw: string | undefined | null): number | null => {
  const text = (raw ?? "").trim();
  if (!/^\d+$/.test(text)) return null;
  const days = Number(text);
  return Number.isSafeInteger(days) && days > 0 ? days : null;
};

/** When a transcript of a call that ended at `endedAt` goes away; null when kept. */
export const keptUntil = (endedAt: number, days: number | null): number | null =>
  days === null ? null : endedAt + days * DAY_MS;

/**
 * The transcripts to delete: the asset named by each `call_ended` event older
 * than `days` at `now`. Nothing else is ever named, whatever else is in the
 * assets folder.
 */
export const expiredTranscripts = (
  events: ReadonlyArray<{ readonly type: string; readonly timestamp: number; readonly data: unknown }>,
  now: number,
  days: number | null,
): string[] => {
  if (days === null) return [];
  const names = new Set<string>();
  for (const event of events) {
    if (event.type !== CallEndedEvent.type) continue;
    const id = (event.data as { transcriptAssetId?: unknown } | null)?.transcriptAssetId;
    if (typeof id !== "string" || id === "") continue;
    if (now - event.timestamp > days * DAY_MS) names.add(id);
  }
  return [...names];
};
