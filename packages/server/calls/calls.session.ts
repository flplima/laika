import type {
  CallClientFrame,
  CallEndReason,
  CallServerFrame,
} from "@laika/shared/call";
import { CALL_OUTPUT_SAMPLE_RATE, CALL_RESUME_GRACE_SEC } from "@laika/shared/call";
import { CallEndedEvent, CallStartedEvent } from "@laika/shared/events";
import { Cause, Clock, Effect, Exit, Queue, type Scope, Stream } from "effect";
import type { AgentTool } from "../core/agent.tool";
import type { Assets } from "../core/assets.service";
import type {
  RealtimeVoiceAdapter,
  RealtimeVoiceEvent,
  RealtimeVoiceSession,
  RealtimeVoiceToolResult,
} from "../core/realtime-voice.service";
import type { Thinking } from "../core/thinking.service";
import type { Events } from "../events/events.service";
import type { SkillRegistry } from "../plugins/plugins.registry";
import { viewCallMode, type EndedCall, type ExportedCallMode } from "../plugins/plugins.call";
import { withCausation, withOrigin } from "../runtime/runtime.causation";
import {
  extendTimer,
  formatClock,
  startTimer,
  tickTimer,
  viewTimer,
  type CallTimerState,
} from "./calls.timer";
import { buildCallTools, declareTool, runCallTool, type CallToolOutcome } from "./calls.tools";
import {
  addFragment,
  closeTurn,
  EMPTY_TRANSCRIPT,
  type CallTranscript,
  type TranscriptStep,
} from "./calls.transcript";
import { keptUntil } from "./calls.retention";

/**
 * One live call, from `start` to its `onEnded` hook.
 *
 * Everything that can happen to it (a client frame, speech either way, a
 * second passing, a tool finishing, the client leaving) is an input on one
 * queue, taken by one fiber. So its state is plain variables that nothing
 * else touches, and the order of things is the order of the queue.
 *
 * The client is an attachment, not the call. When it goes away the call waits
 * `CALL_RESUME_GRACE_SEC` for another to take its place (`client_back`), with
 * the clock running and the model told to be quiet. What a client sends says
 * who it is `from`: once replaced, a client is ignored, its leaving included.
 */

export interface CallClient {
  readonly send: (frame: CallServerFrame) => Effect.Effect<void>;
  readonly sendAudio: (pcm: Uint8Array) => Effect.Effect<void>;
  readonly close: Effect.Effect<void>;
}

export type CallInput =
  | { readonly type: "client_frame"; readonly from: CallClient; readonly frame: CallClientFrame }
  | { readonly type: "client_audio"; readonly from: CallClient; readonly pcm: Uint8Array }
  | { readonly type: "client_gone"; readonly from: CallClient }
  /** A socket whose `resume` checked out, even if the old one looks open. */
  | { readonly type: "client_back"; readonly client: CallClient }
  /** The wait that began with the `drop`th drop is over. */
  | { readonly type: "grace_over"; readonly drop: number }
  | { readonly type: "ready"; readonly voice: RealtimeVoiceSession }
  | { readonly type: "not_ready"; readonly message: string }
  | { readonly type: "voice"; readonly event: RealtimeVoiceEvent }
  | { readonly type: "bookmark"; readonly category: string; readonly summary: string }
  | { readonly type: "tool_done"; readonly call: ToolCall; readonly outcome: CallToolOutcome }
  /** Someone asked a thread to stop: this call's, if it is its thread. */
  | { readonly type: "thread_cancel"; readonly threadId: string }
  | { readonly type: "tick" };

interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly atSec: number;
  ok: boolean;
}

/**
 * The call's thread (`threads/`, `kind: "call"`): started as the call goes
 * live, ended with it. Null when there are no threads (some tests).
 */
export interface CallThreads {
  /** The thread's id, or null when it could not be logged. */
  readonly start: (opts: {
    readonly callId: string;
    readonly mode: string;
    readonly title: string;
  }) => Effect.Effect<string | null>;
  readonly end: (
    threadId: string,
    outcome: { readonly ok: true; readonly answer: string } | { readonly ok: false; readonly error: string },
  ) => Effect.Effect<void>;
}

/** What a call's thread ends with: `Call ended after 12:04 · 2 bookmarks`. */
export const callEndLine = (durationSec: number, bookmarks: number): string =>
  `Call ended after ${formatClock(durationSec)}` +
  (bookmarks > 0 ? ` · ${bookmarks} bookmark${bookmarks === 1 ? "" : "s"}` : "");

export interface CallDeps {
  readonly voice: RealtimeVoiceAdapter;
  readonly registry: Pick<SkillRegistry["Service"], "pluginTools" | "buildBaseContext">;
  readonly events: Pick<Events["Service"], "emit">;
  readonly assets: Pick<Assets["Service"], "store">;
  readonly thinking: Pick<Thinking["Service"], "clear">;
  /** `CALL_TRANSCRIPT_DAYS`: null/absent keeps transcripts forever. */
  readonly transcriptDays?: number | null;
  readonly threads?: CallThreads | null;
}

const BRIEFING_TIMEOUT = "30 seconds";
const ON_ENDED_TIMEOUT = "2 minutes";
/** PCM16 mono. */
const OUTPUT_BYTES_PER_MS = (CALL_OUTPUT_SAMPLE_RATE * 2) / 1000;

const LINE_DROPPED =
  "[LINE DROPPED] The user's connection dropped: they cannot hear you. Stop talking and wait.";
const LINE_BACK =
  "[LINE BACK] The user's connection dropped for a moment and is back. They may have missed your last words.";

/** Answer a `resume` that cannot be honored. */
export const refuseResume = (client: CallClient, message: string): Effect.Effect<void> =>
  client
    .send({ type: "ended", reason: "dropped", durationSec: 0, message })
    .pipe(Effect.andThen(client.close));

/** The rules of any call, after the mode's own prompt. */
const composeSystem = (
  entry: ExportedCallMode,
  briefing: { readonly system: string; readonly context?: string },
): string =>
  [
    briefing.system.trim(),
    [
      "# This call",
      `- It is a live voice call, in ${entry.mode.language}: speak that language unless the user asks for another.`,
      "- Messages in [BRACKETS] come from the system, not from the user. Follow them; never read them aloud or mention them.",
      "- Your tools only read. bookmark_insight saves a line for after the call and changes nothing else.",
    ].join("\n"),
    ...(briefing.context?.trim() ? [`# Context\n${briefing.context.trim()}`] : []),
  ].join("\n\n");

export const runCall = (
  deps: CallDeps,
  opts: {
    readonly callId: string;
    /** What `started` hands the client, for a later `resume`. */
    readonly resumeToken: string;
    readonly entry: ExportedCallMode;
    readonly client: CallClient;
    readonly inbox: Queue.Queue<CallInput>;
    /** The line is free again: another call may start. */
    readonly hungUp: Effect.Effect<void>;
  },
): Effect.Effect<void> => {
  const { callId, entry, inbox } = opts;
  const { mode } = entry;
  const put = (input: CallInput) => Effect.asVoid(Queue.offer(inbox, input));

  // ── State ────────────────────────────────────────────────────────────────
  /** Null while the call waits for its client to come back. */
  let client: CallClient | null = opts.client;
  let drops = 0;
  let droppedAt = 0;
  /** Kept for the client's return: frames it would miss, and answers the model would speak. */
  const missedFrames: CallServerFrame[] = [];
  const heldResults: RealtimeVoiceToolResult[] = [];
  /** What went wrong, for a person, when the call ends by `error`. */
  let failure = "Something went wrong on the server.";
  /** Set once the call is live; it stays set after the call ends. */
  let voice: RealtimeVoiceSession | null = null;
  let tools: ReadonlyArray<AgentTool> = [];
  let startedAt = 0;
  let startedEventId: string | null = null;
  /** The call's thread, once it is live. */
  let threadId: string | null = null;
  let endedAt = 0;
  let timer: CallTimerState = startTimer(mode);
  let transcript: CallTranscript = EMPTY_TRANSCRIPT;
  let muted = false;
  /** The model's turn is open, as far as the provider said. */
  let modelTurn = false;
  /** When the client will have played what it was sent, epoch ms. */
  let playedAt = 0;
  const bookmarks: Array<{ category: string; summary: string; atSec: number }> = [];
  const toolCalls: ToolCall[] = [];

  const elapsedAt = (now: number) =>
    voice === null ? 0 : Math.max(0, Math.floor((now - startedAt) / 1000));
  const elapsed = Effect.map(Clock.currentTimeMillis, elapsedAt);
  /** Whether the client is hearing the model; nobody is when it is away. */
  const speaking = (now: number) => client !== null && (modelTurn || now < playedAt);

  const send = (frame: CallServerFrame): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (client) return client.send(frame);
      if (frame.type === "tool" || frame.type === "bookmark") missedFrames.push(frame);
      return Effect.void;
    });

  const show = (step: TranscriptStep): Effect.Effect<void> => {
    transcript = step.transcript;
    return Effect.forEach(
      step.shown,
      (turn) => send({ type: "transcript", ...turn }),
      { discard: true },
    );
  };

  /** A plugin's context, on this fiber's causation. */
  const contextFor = Effect.map(
    Effect.context<never>(),
    (runtime) => (plugin: string) => deps.registry.buildBaseContext(plugin, runtime),
  );

  // ── Before the call: the briefing, the tools, the line to the model ──────
  const prepare: Effect.Effect<void, never, Scope.Scope> = Effect.gen(function* () {
    const ctxFor = yield* contextFor;
    const box = buildCallTools({
      wanted: mode.tools ?? [],
      pluginTools: deps.registry.pluginTools,
      ctxFor,
      timer: Effect.map(elapsed, (sec) => viewTimer(timer, sec)),
      bookmark: (category, summary) => put({ type: "bookmark", category, summary }),
    });
    for (const note of box.left) yield* Effect.logWarning(`Calls: ${entry.id} goes without ${note}`);
    tools = box.tools;

    const { reply: _reply, ...ctx } = ctxFor(entry.plugin);
    const briefing = yield* Effect.tryPromise(async () => mode.briefing(ctx)).pipe(
      Effect.timeout(BRIEFING_TIMEOUT),
      Effect.ensuring(deps.thinking.clear()),
    );
    const session = yield* deps.voice.open({
      system: composeSystem(entry, briefing),
      language: mode.language,
      tools: tools.map(declareTool),
    });
    yield* put({ type: "ready", voice: session });
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.logError(`Calls: ${entry.id} could not start`, cause).pipe(
            Effect.andThen(
              put({ type: "not_ready", message: "The call could not start. The server log says why." }),
            ),
          ),
    ),
  );

  const goLive = (session: RealtimeVoiceSession): Effect.Effect<void, never, Scope.Scope> =>
    Effect.gen(function* () {
      startedAt = yield* Clock.currentTimeMillis;
      voice = session;
      timer = startTimer(mode);
      threadId = deps.threads
        ? yield* deps.threads.start({ callId, mode: entry.id, title: mode.title })
        : null;
      yield* send({
        type: "started",
        callId,
        resumeToken: opts.resumeToken,
        mode: viewCallMode(entry),
        startedAt,
        limitSec: timer.limitSec,
      });
      const event = yield* emitLogged(CallStartedEvent.type, {
        callId,
        mode: entry.id,
        title: mode.title,
        startedAt,
        durationSec: mode.durationSec,
        ...(threadId ? { threadId } : {}),
      });
      startedEventId = (event?.id as string | undefined) ?? null;
      yield* send({ type: "timer", ...viewTimer(timer, 0) });
      yield* Effect.forkScoped(
        Stream.runForEach(session.events, (event) => put({ type: "voice", event })),
      );
      // On whole seconds since the start, so no second is skipped or repeated.
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            yield* Effect.sleep(1000 - ((now - startedAt) % 1000));
            yield* put({ type: "tick" });
          }),
        ),
      );
      const opening = timer.phases[timer.phaseIndex]?.nudge;
      yield* session.sendText(
        `[CALL CONNECTED] The user is on the line. Greet them and begin.${opening ? ` ${opening}` : ""}`,
      );
    });

  const emitLogged = (type: string, data: unknown) =>
    deps.events
      .emit({ type, data, causationId: startedEventId })
      .pipe(
        Effect.catch((e) =>
          Effect.logError(`Calls: ${type} of ${callId} not logged: ${e.message}`).pipe(
            Effect.as(null),
          ),
        ),
      );

  // ── During the call. Each returns why the call is over, or null. ─────────
  type Verdict = CallEndReason | "abandoned" | null;

  const onVoice = (event: RealtimeVoiceEvent): Effect.Effect<Verdict, never, Scope.Scope> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      switch (event.type) {
        case "audio":
          yield* show(closeTurn(transcript, "user"));
          if (!client) return null;
          modelTurn = true;
          playedAt = Math.max(now, playedAt) + event.pcm.byteLength / OUTPUT_BYTES_PER_MS;
          yield* client.sendAudio(event.pcm);
          return null;
        case "transcript":
          if (event.speaker === "assistant" && client) modelTurn = true;
          yield* show(
            addFragment(transcript, {
              speaker: event.speaker,
              text: event.text,
              atSec: elapsedAt(now),
            }),
          );
          return null;
        case "interrupted":
          modelTurn = false;
          playedAt = now;
          yield* show(closeTurn(transcript, "assistant"));
          yield* send({ type: "interrupted" });
          return null;
        case "turn_complete":
          modelTurn = false;
          yield* show(closeTurn(transcript));
          return null;
        case "tool_call": {
          const call: ToolCall = {
            id: event.id,
            name: event.name,
            atSec: elapsedAt(now),
            ok: false,
          };
          toolCalls.push(call);
          yield* send({ type: "tool", id: call.id, name: call.name, status: "started" });
          yield* Effect.forkScoped(
            runCallTool(tools, call.name, event.args).pipe(
              // A tool may have lit the chat's "Thinking…" with ctx.ai.
              Effect.ensuring(deps.thinking.clear()),
              Effect.flatMap((outcome) => put({ type: "tool_done", call, outcome })),
            ),
          );
          return null;
        }
        case "going_away":
          yield* Effect.logDebug(`Calls: ${callId}: the voice model is reconnecting`);
          return null;
        case "closed":
          yield* Effect.logError(`Calls: ${callId}: the voice model hung up: ${event.reason}`);
          failure = "The voice model hung up.";
          return "error";
      }
    });

  const onTick: Effect.Effect<Verdict> = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const tick = tickTimer(timer, elapsedAt(now));
    timer = tick.state;
    yield* send({ type: "timer", ...tick.view });
    for (const nudge of tick.nudges) yield* voice!.sendNote(nudge);
    if (tick.due === "cap") return "cap";
    return tick.due === "limit" && !speaking(now) ? "timer" : null;
  });

  /** The client went away: hold the line for it, and quiet the model. */
  const onGone: Effect.Effect<void, never, Scope.Scope> = Effect.gen(function* () {
    client = null;
    droppedAt = yield* Clock.currentTimeMillis;
    const drop = ++drops;
    modelTurn = false;
    playedAt = droppedAt;
    if (!muted) yield* voice!.pauseAudio;
    yield* voice!.interrupt(LINE_DROPPED);
    yield* Effect.forkScoped(
      Effect.sleep(CALL_RESUME_GRACE_SEC * 1000).pipe(
        Effect.andThen(put({ type: "grace_over", drop })),
      ),
    );
  });

  /** A new socket takes the call, from nobody or from a socket left half open. */
  const onBack = (next: CallClient): Effect.Effect<void> =>
    Effect.gen(function* () {
      const old = client;
      client = next;
      if (old) yield* old.close;
      yield* send({ type: "resumed", callId, ...viewTimer(timer, yield* elapsed), muted });
      for (const frame of missedFrames.splice(0)) yield* send(frame);
      yield* voice!.sendNote(LINE_BACK);
      for (const result of heldResults.splice(0)) yield* voice!.sendToolResult(result);
    });

  const onFrame = (frame: CallClientFrame): Effect.Effect<Verdict> =>
    Effect.gen(function* () {
      switch (frame.type) {
        case "end":
          return "user";
        case "mute":
          if (frame.muted && !muted) yield* voice!.pauseAudio;
          muted = frame.muted;
          return null;
        case "extend": {
          const sec = yield* elapsed;
          const { state, grantedSec } = extendTimer(timer);
          timer = state;
          yield* send({ type: "timer", ...viewTimer(timer, sec) });
          if (grantedSec > 0) {
            yield* voice!.sendNote(
              `[TIMER] The user added time: ${formatClock(timer.limitSec - sec)} left now. No need to wrap up yet.`,
            );
          }
          return null;
        }
        case "start":
        case "resume":
          yield* send({ type: "error", message: "This call has already started." });
          return null;
      }
    });

  const handle = (input: CallInput): Effect.Effect<Verdict, never, Scope.Scope> =>
    Effect.gen(function* () {
      if (!voice) {
        // Still preparing: only going live, failing or leaving matter. No
        // `client_back` can come: the token goes out with `started`.
        if (input.type === "ready") yield* goLive(input.voice);
        if (input.type === "not_ready") {
          yield* send({ type: "error", message: input.message });
          return "abandoned";
        }
        const left =
          input.type === "client_gone" ||
          (input.type === "client_frame" && input.frame.type === "end");
        return left ? "abandoned" : null;
      }
      switch (input.type) {
        case "thread_cancel":
          // As the client's End: any device can hang up through the thread.
          return threadId !== null && input.threadId === threadId ? "user" : null;
        case "client_audio":
          if (input.from === client && !muted) yield* voice.sendAudio(input.pcm);
          return null;
        case "client_frame":
          return input.from === client ? yield* onFrame(input.frame) : null;
        case "client_gone":
          if (input.from === client) yield* onGone;
          return null;
        case "client_back":
          yield* onBack(input.client);
          return null;
        case "grace_over":
          return client === null && input.drop === drops ? "dropped" : null;
        case "voice":
          return yield* onVoice(input.event);
        case "tick":
          return yield* onTick;
        case "bookmark": {
          const { category, summary } = input;
          bookmarks.push({ category, summary, atSec: yield* elapsed });
          yield* send({ type: "bookmark", category, summary });
          return null;
        }
        case "tool_done": {
          const { call, outcome } = input;
          call.ok = outcome.ok;
          yield* send({
            type: "tool",
            id: call.id,
            name: call.name,
            status: outcome.ok ? "done" : "failed",
          });
          const result: RealtimeVoiceToolResult = outcome.ok
            ? { id: call.id, name: call.name, output: outcome.output }
            : { id: call.id, name: call.name, error: outcome.error };
          // The model answers a result aloud: not to an empty line.
          if (client) yield* voice.sendToolResult(result);
          else heldResults.push(result);
          return null;
        }
        case "ready":
        case "not_ready":
          return null;
      }
    });

  const talk: Effect.Effect<Exclude<Verdict, null>> = Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.forkScoped(prepare);
      for (;;) {
        const verdict = yield* handle(yield* Queue.take(inbox));
        if (verdict) return verdict;
      }
    }),
  );

  // ── After the call ───────────────────────────────────────────────────────

  /** Free the line, and answer a `resume` that came as the call ended. */
  const hangUp = Effect.gen(function* () {
    yield* opts.hungUp;
    for (const input of yield* Queue.clear(inbox)) {
      if (input.type === "client_back") {
        yield* refuseResume(input.client, "That call is already over.");
      }
    }
  });

  const closeClient = Effect.suspend(() => client?.close ?? Effect.void);

  /** Tell the client, free the line, keep the transcript, log the event. */
  const conclude = (reason: CallEndReason) =>
    Effect.gen(function* () {
      // Nobody was there for the wait: a dropped call lasted until the drop.
      endedAt = reason === "dropped" ? droppedAt : yield* Clock.currentTimeMillis;
      const durationSec = elapsedAt(endedAt);
      yield* show(closeTurn(transcript));
      yield* send({
        type: "ended",
        reason,
        durationSec,
        ...(reason === "error" ? { message: failure } : {}),
      });
      yield* closeClient;
      yield* hangUp;
      const ended: EndedCall = {
        callId,
        mode: entry.id,
        reason,
        startedAt,
        durationSec,
        transcript: transcript.turns,
        bookmarks,
        toolCalls: toolCalls.map(({ name, atSec, ok }) => ({ name, atSec, ok })),
      };
      const stored =
        ended.transcript.length === 0
          ? null
          : yield* deps.assets
              .store(Buffer.from(JSON.stringify(ended, null, 2), "utf-8"), {
                mimeType: "application/json",
                filename: `call-${callId}.json`,
              })
              .pipe(
                Effect.map((a) => a.url.split("/").pop()!),
                Effect.catch((e) =>
                  Effect.logError(`Calls: transcript of ${callId} not stored: ${e.message}`).pipe(
                    Effect.as(null),
                  ),
                ),
              );
      const keptUntilMs = keptUntil(yield* Clock.currentTimeMillis, deps.transcriptDays ?? null);
      const event = yield* emitLogged(CallEndedEvent.type, {
        callId,
        mode: entry.id,
        title: mode.title,
        reason,
        durationSec,
        bookmarks,
        ...(stored ? { transcriptAssetId: stored } : {}),
        ...(stored && keptUntilMs !== null ? { transcriptKeptUntil: keptUntilMs } : {}),
        ...(threadId ? { threadId } : {}),
      });
      if (threadId && deps.threads) {
        yield* deps.threads.end(
          threadId,
          reason === "error"
            ? { ok: false, error: failure }
            : { ok: true, answer: callEndLine(durationSec, bookmarks.length) },
        );
      }
      return { ended, eventId: (event?.id as string | undefined) ?? null };
    });

  const afterwards = (ended: EndedCall, eventId: string | null) =>
    mode.onEnded
      ? withOrigin(
          { skill: entry.plugin, handler: `call:${mode.id}` },
          withCausation(
            eventId,
            Effect.gen(function* () {
              const ctx = (yield* contextFor)(entry.plugin);
              yield* Effect.tryPromise(async () => mode.onEnded!(ended, ctx)).pipe(
                Effect.timeout(ON_ENDED_TIMEOUT),
              );
            }),
          ),
        ).pipe(
          Effect.catchCause((cause) => Effect.logError(`Calls: ${entry.id} onEnded failed`, cause)),
          Effect.ensuring(deps.thinking.clear()),
        )
      : Effect.void;

  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const outcome = yield* Effect.exit(restore(talk));
      const verdict = Exit.isSuccess(outcome) ? outcome.value : "error";
      const cut = Exit.isFailure(outcome) && Cause.hasInterruptsOnly(outcome.cause);
      if (Exit.isFailure(outcome) && !cut) {
        yield* Effect.logError(`Calls: ${callId} crashed`, outcome.cause);
      }
      if (cut) failure = "The server stopped.";
      if (verdict === "abandoned" || voice === null) {
        yield* closeClient;
        yield* hangUp;
        return;
      }
      // Cut by a shutdown, the call is still logged; only its hook is skipped.
      const { ended, eventId } = yield* conclude(verdict);
      if (!cut) yield* restore(afterwards(ended, eventId));
    }),
  );
};
