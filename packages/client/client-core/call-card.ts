/**
 * The card a finished voice call leaves in the chat, from its `call_ended`
 * event: a message of type `call`, so it is stored, paged and replayed like
 * any other and sits at the event's place in time. Its text is markdown and its
 * transcript a link chip, which every client's bubble already draws.
 */

import type { BaseEventJSON } from "@laika/shared/base-event.class";
import type { CallEndReason } from "@laika/shared/call";
import type { CallEndedData } from "@laika/shared/events";
import type { Message } from "./message";

export const CALL_MESSAGE_TYPE = "call";

export const isCallCard = (message: { readonly type: string }): boolean =>
  message.type === CALL_MESSAGE_TYPE;

/** `95` → `1:35`. */
export const formatCallTime = (sec: number): string => {
  const whole = Math.max(0, Math.floor(sec));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};

/** Only the ends worth telling: hanging up and running out of time are not. */
const REASON_IN_WORDS: Partial<Record<CallEndReason, string>> = {
  dropped: "connection dropped",
  error: "ended on an error",
  cap: "cut off at the time limit",
};

/** On one line, so it cannot break out of its list item. */
const oneLine = (text: unknown): string =>
  typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";

/** `title` is newer than the event: a call logged before it has only `mode`. */
type WireCallEnded = Partial<CallEndedData> & { readonly title?: string };

const cardText = (data: WireCallEnded): string => {
  const title = oneLine(data.title ?? data.mode) || "Call";
  const head = [
    `📞 **${title}**`,
    formatCallTime(Number(data.durationSec) || 0),
    data.reason ? REASON_IN_WORDS[data.reason] : undefined,
  ];
  const bookmarks = (
    Array.isArray(data.bookmarks) ? data.bookmarks : []
  ).flatMap((b) => {
    const category = oneLine(b?.category);
    const summary = oneLine(b?.summary);
    if (!category && !summary) return [];
    return [
      `- ${[category && `**${category}**`, summary].filter(Boolean).join(": ")}`,
    ];
  });
  return [head.filter(Boolean).join(" · "), ...bookmarks].join("\n");
};

/**
 * The transcript link shows while the transcript is still there: always for a
 * call without `transcriptKeptUntil`, and until that moment otherwise. Worked
 * out when the message is built, not live.
 */
export const callCardMessage = (
  event: Pick<BaseEventJSON<unknown>, "id" | "timestamp" | "data">,
  now: number = Date.now(),
): Message => {
  const data = (event.data ?? {}) as WireCallEnded;
  const until = data.transcriptKeptUntil;
  const gone = typeof until === "number" && now >= until;
  const transcript = gone ? undefined : data.transcriptAssetId;
  return {
    id: event.id,
    type: CALL_MESSAGE_TYPE,
    content: cardText(data),
    role: "assistant",
    createdAt: new Date(event.timestamp).toISOString(),
    ...(transcript
      ? {
          metadata: JSON.stringify({
            attachments: [
              {
                kind: "url",
                url: `/api/assets/${encodeURIComponent(transcript)}`,
                title: "Transcript",
              },
            ],
          }),
        }
      : {}),
  };
};
