import type { Message } from "./message";

/**
 * The XState machine keeps `messages` and `pendingMessages` **newest-first**: the
 * local-database load uses a descending `createdAt` cursor and every insert
 * prepends (see app/actions.ts). The chat UI, however, renders top→bottom with
 * the newest message at the BOTTOM (like any chat app). So the display list
 * must be oldest→newest.
 *
 * Order by `createdAt` (ISO 8601 — lex-sortable == chronological), falling back
 * to `id` as a tiebreaker for messages minted in the same millisecond. We sort
 * by the timestamp rather than by `id` alone because ids are only chronological
 * when they're UUIDv7: the log has historically also accrued UUIDv4-id messages
 * (from older clients / test harnesses), whose random ids sort *after* every
 * `019f…` UUIDv7 and would otherwise yank weeks-old messages to the bottom as if
 * they were the newest. `createdAt` is the same key the load cursor uses, so
 * display order stays consistent with storage order. Pending user messages —
 * stamped with the current time — still fall at the end.
 */
export function orderMessagesForDisplay(
  messages: Message[],
  pendingMessages: Message[] = [],
): Message[] {
  return [...pendingMessages, ...messages].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}
