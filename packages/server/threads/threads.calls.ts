import { Effect } from "effect";
import {
  ThreadCompletedEvent,
  ThreadFailedEvent,
  ThreadStartedEvent,
  type CallEndedData,
  type ThreadCompletedData,
  type ThreadFailedData,
  type ThreadStartedData,
} from "@laika/shared/events";
import { slugifyThreadName, uniqueThreadName } from "@laika/shared/thread-names";
import type { Assets } from "../core/assets.service";
import type { Events, ServerEvent } from "../events/events.service";
import { ThreadError } from "../runtime/runtime.errors";
import type { ThreadTurn } from "./threads.conversation";
import { isLiveCall, type ThreadView } from "./threads.fold";

/**
 * Call threads: a voice call is a thread while it lasts (`kind: "call"`), then
 * a text thread a message can run. Its run 0 is the call itself, so no agent
 * runs for it; the call's end ends it.
 */

/** How much of a call's transcript a later run reads: the end of it. */
const MAX_CALL_TRANSCRIPT_CHARS = 40_000;

/**
 * A call's transcript asset (`EndedCall` as JSON) as lines a thread's model
 * reads, `[m:ss] User: …`. Null when it holds no turns. The end is kept
 * when it is too long.
 */
export const callTranscriptText = (raw: unknown): string | null => {
  const turns = (raw as { transcript?: unknown } | null)?.transcript;
  if (!Array.isArray(turns)) return null;
  const lines: string[] = [];
  for (const t of turns as Array<{ speaker?: unknown; text?: unknown; atSec?: unknown }>) {
    if (typeof t?.text !== "string" || !t.text.trim()) continue;
    const sec = typeof t.atSec === "number" ? Math.max(0, Math.floor(t.atSec)) : 0;
    const at = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
    lines.push(`[${at}] ${t.speaker === "assistant" ? "You" : "User"}: ${t.text.trim()}`);
  }
  if (lines.length === 0) return null;
  const text = lines.join("\n");
  return text.length <= MAX_CALL_TRANSCRIPT_CHARS
    ? text
    : `[the start of the call is cut]\n${text.slice(-MAX_CALL_TRANSCRIPT_CHARS)}`;
};

/**
 * A call thread's conversation with the call's transcript in its first turn
 * (the call's own), for one run. The turns as they are without one.
 */
export const withCallTranscript = (
  turns: ThreadTurn[],
  transcript: string | null,
): ThreadTurn[] => {
  const first = turns[0];
  if (!transcript || first?.role !== "user") return turns;
  return [
    {
      role: "user",
      content: `${first.content}\n\nThe call's transcript (\"You\" is you, on the call):\n${transcript}`,
    },
    ...turns.slice(1),
  ];
};

/**
 * A call's transcript as text, from its asset, for a run of the call's
 * thread after the call. Read now and never logged: transcripts are
 * assets so they can expire (`CALL_TRANSCRIPT_DAYS`). Null when there is
 * none, it expired, or it can't be read.
 */
export const readCallTranscript = (
  assets: Assets["Service"],
  ended: CallEndedData | undefined,
): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    if (!ended?.transcriptAssetId) return null;
    if (ended.transcriptKeptUntil !== undefined && ended.transcriptKeptUntil <= Date.now()) {
      return null;
    }
    const bytes = yield* assets.read(ended.transcriptAssetId);
    if (!bytes) return null;
    try {
      return callTranscriptText(JSON.parse(bytes.toString("utf-8")));
    } catch {
      return null;
    }
  });

/** What `ThreadsApi.startCall` takes. */
export interface StartCallOptions {
  readonly callId: string;
  /** The call mode's id, `<plugin>__<mode>`: the thread's parent is `call:<it>`. */
  readonly mode: string;
  /** The mode's title: the thread's title and, made into one, its `#name`. */
  readonly title: string;
}

/** How a call ended, for its thread: one plain line, or why it failed. */
export type CallThreadOutcome =
  | { readonly ok: true; readonly answer: string }
  | { readonly ok: false; readonly error: string };

/** What the call threads need from the Threads service. */
export interface CallThreadsDeps {
  readonly events: Events["Service"];
  readonly threads: ReadonlyMap<string, ThreadView>;
  readonly takenNames: () => Set<string>;
  readonly toolNames: ReadonlyArray<string>;
  readonly defaultMaxSteps: number;
  readonly defaultTimeoutMs: number;
  /** Apply an event the service logged, at once. */
  readonly onEvent: (event: ServerEvent) => Effect.Effect<void>;
  /** Log a terminal event and apply it at once. */
  readonly emitTerminal: (input: { type: string; data: unknown }) => Effect.Effect<void>;
}

export const makeCallThreads = (deps: CallThreadsDeps) => {
  const { events, threads, takenNames, toolNames, defaultMaxSteps, defaultTimeoutMs } = deps;

  /**
   * A live call's thread (`kind: "call"`): logged as the call goes live. No
   * agent runs for it; {@link endCall} ends it when the call ends.
   */
  const startCall = (opts: StartCallOptions): Effect.Effect<{ threadId: string }, ThreadError> =>
    Effect.gen(function* () {
      const title = opts.title.trim() || "Voice call";
      const line = `A voice call in the "${title}" mode.`;
      const event = yield* events
        .emit({
          type: ThreadStartedEvent.type,
          data: {
            parentId: `call:${opts.mode}`,
            title,
            name: uniqueThreadName(slugifyThreadName(title), takenNames()),
            description: line,
            goal: line,
            tools: [...toolNames],
            model: "default",
            budget: { maxSteps: defaultMaxSteps, timeoutMs: defaultTimeoutMs },
            kind: "call",
            callId: opts.callId,
          } satisfies ThreadStartedData,
        })
        .pipe(
          Effect.mapError(
            (cause) => new ThreadError({ message: "Could not log the call's thread", cause }),
          ),
        );
      yield* deps.onEvent(event);
      return { threadId: event.id };
    });

  /**
   * The call ended: its thread's terminal event, never a main-conversation
   * turn (`notified`). A no-op for a thread that already ended.
   */
  const endCall = (
    threadId: string,
    outcome: CallThreadOutcome,
  ): Effect.Effect<void, ThreadError> =>
    Effect.gen(function* () {
      const view = threads.get(threadId);
      if (!view || view.kind !== "call") {
        return yield* Effect.fail(new ThreadError({ message: `No call thread ${threadId}` }));
      }
      if (!isLiveCall(view)) return;
      yield* deps.emitTerminal(
        outcome.ok
          ? {
              type: ThreadCompletedEvent.type,
              data: {
                threadId,
                answer: outcome.answer,
                stopReason: "completed",
                run: 0,
                notified: true,
              } satisfies ThreadCompletedData,
            }
          : {
              type: ThreadFailedEvent.type,
              data: {
                threadId,
                error: outcome.error,
                run: 0,
                notified: true,
              } satisfies ThreadFailedData,
            },
      );
    });


  return { startCall, endCall };
};
