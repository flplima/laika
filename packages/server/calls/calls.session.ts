import type {
  CallClientFrame,
  CallEndReason,
  CallServerFrame,
} from "@laika/shared/call";
import { CALL_OUTPUT_SAMPLE_RATE } from "@laika/shared/call";
import { CallEndedEvent, CallStartedEvent } from "@laika/shared/events";
import { uuidv7 } from "@laika/shared/uuid-v7";
import { Cause, Clock, Effect, Exit, Queue, type Scope, Stream } from "effect";
import { randomBytes } from "node:crypto";
import type { AgentTool } from "../core/agent.tool";
import type { Assets } from "../core/assets.service";
import type {
  RealtimeVoiceAdapter,
  RealtimeVoiceEvent,
  RealtimeVoiceSession,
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

/**
 * One live call, from `start` to its `onEnded` hook.
 *
 * Everything that can happen to it (a client frame, speech either way, a
 * second passing, a tool finishing, the client leaving) is an input on one
 * queue, taken by one fiber. So its state is plain variables that nothing
 * else touches, and the order of things is the order of the queue.
 *
 * The client is an attachment, not the call: the socket's route only puts
 * inputs on the queue. That is what lets a later `resume` hand the same call
 * a new client; today `client_gone` just ends it.
 */

export interface CallClient {
  readonly send: (frame: CallServerFrame) => Effect.Effect<void>;
  readonly sendAudio: (pcm: Uint8Array) => Effect.Effect<void>;
  readonly close: Effect.Effect<void>;
}

export type CallInput =
  | { readonly type: "client_frame"; readonly frame: CallClientFrame }
  | { readonly type: "client_audio"; readonly pcm: Uint8Array }
  | { readonly type: "client_gone" }
  | { readonly type: "ready"; readonly voice: RealtimeVoiceSession }
  | { readonly type: "not_ready"; readonly message: string }
  | { readonly type: "voice"; readonly event: RealtimeVoiceEvent }
  | { readonly type: "bookmark"; readonly category: string; readonly summary: string }
  | { readonly type: "tool_done"; readonly call: ToolCall; readonly outcome: CallToolOutcome }
  | { readonly type: "tick" };

interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly atSec: number;
  ok: boolean;
}

export interface CallDeps {
  readonly voice: RealtimeVoiceAdapter;
  readonly registry: Pick<SkillRegistry["Service"], "pluginTools" | "buildBaseContext">;
  readonly events: Pick<Events["Service"], "emit">;
  readonly assets: Pick<Assets["Service"], "store">;
  readonly thinking: Pick<Thinking["Service"], "clear">;
}

const BRIEFING_TIMEOUT = "30 seconds";
const ON_ENDED_TIMEOUT = "2 minutes";
/** PCM16 mono. */
const OUTPUT_BYTES_PER_MS = (CALL_OUTPUT_SAMPLE_RATE * 2) / 1000;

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
    readonly entry: ExportedCallMode;
    readonly client: CallClient;
    readonly inbox: Queue.Queue<CallInput>;
    /** The line is free again: another call may start. */
    readonly hungUp: Effect.Effect<void>;
  },
): Effect.Effect<void> => {
  const { entry, client, inbox } = opts;
  const { mode } = entry;
  const callId = uuidv7();
  const put = (input: CallInput) => Effect.asVoid(Queue.offer(inbox, input));

  // ── State ────────────────────────────────────────────────────────────────
  /** Set once the call is live; it stays set after the call ends. */
  let voice: RealtimeVoiceSession | null = null;
  let tools: ReadonlyArray<AgentTool> = [];
  let startedAt = 0;
  let startedEventId: string | null = null;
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
  const speaking = (now: number) => modelTurn || now < playedAt;

  const show = (step: TranscriptStep): Effect.Effect<void> => {
    transcript = step.transcript;
    return Effect.forEach(
      step.shown,
      (turn) => client.send({ type: "transcript", ...turn }),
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
      yield* client.send({
        type: "started",
        callId,
        resumeToken: randomBytes(24).toString("base64url"),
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
      });
      startedEventId = (event?.id as string | undefined) ?? null;
      yield* client.send({ type: "timer", ...viewTimer(timer, 0) });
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
          modelTurn = true;
          playedAt = Math.max(now, playedAt) + event.pcm.byteLength / OUTPUT_BYTES_PER_MS;
          yield* client.sendAudio(event.pcm);
          return null;
        case "transcript":
          if (event.speaker === "assistant") modelTurn = true;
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
          yield* client.send({ type: "interrupted" });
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
          yield* client.send({ type: "tool", id: call.id, name: call.name, status: "started" });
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
          yield* client.send({ type: "error", message: "The voice model hung up." });
          return "error";
      }
    });

  const onTick: Effect.Effect<Verdict> = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const tick = tickTimer(timer, elapsedAt(now));
    timer = tick.state;
    yield* client.send({ type: "timer", ...tick.view });
    for (const nudge of tick.nudges) yield* voice!.sendNote(nudge);
    if (tick.due === "cap") return "cap";
    return tick.due === "limit" && !speaking(now) ? "timer" : null;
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
          yield* client.send({ type: "timer", ...viewTimer(timer, sec) });
          if (grantedSec > 0) {
            yield* voice!.sendNote(
              `[TIMER] The user added time: ${formatClock(timer.limitSec - sec)} left now. No need to wrap up yet.`,
            );
          }
          return null;
        }
        case "start":
        case "resume":
          yield* client.send({ type: "error", message: "This call has already started." });
          return null;
      }
    });

  const handle = (input: CallInput): Effect.Effect<Verdict, never, Scope.Scope> =>
    Effect.gen(function* () {
      if (!voice) {
        // Still preparing: only going live, failing or leaving matter.
        if (input.type === "ready") yield* goLive(input.voice);
        if (input.type === "not_ready") {
          yield* client.send({ type: "error", message: input.message });
          return "abandoned";
        }
        const left =
          input.type === "client_gone" ||
          (input.type === "client_frame" && input.frame.type === "end");
        return left ? "abandoned" : null;
      }
      switch (input.type) {
        case "client_audio":
          if (!muted) yield* voice.sendAudio(input.pcm);
          return null;
        case "client_frame":
          return yield* onFrame(input.frame);
        case "client_gone":
          return "dropped";
        case "voice":
          return yield* onVoice(input.event);
        case "tick":
          return yield* onTick;
        case "bookmark": {
          const { category, summary } = input;
          bookmarks.push({ category, summary, atSec: yield* elapsed });
          yield* client.send({ type: "bookmark", category, summary });
          return null;
        }
        case "tool_done": {
          const { call, outcome } = input;
          call.ok = outcome.ok;
          yield* client.send({
            type: "tool",
            id: call.id,
            name: call.name,
            status: outcome.ok ? "done" : "failed",
          });
          yield* voice.sendToolResult(
            outcome.ok
              ? { id: call.id, name: call.name, output: outcome.output }
              : { id: call.id, name: call.name, error: outcome.error },
          );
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

  /** Tell the client, free the line, keep the transcript, log the event. */
  const conclude = (reason: CallEndReason) =>
    Effect.gen(function* () {
      endedAt = yield* Clock.currentTimeMillis;
      const durationSec = elapsedAt(endedAt);
      yield* show(closeTurn(transcript));
      yield* client.send({ type: "ended", reason, durationSec });
      yield* client.close;
      yield* opts.hungUp;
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
      const event = yield* emitLogged(CallEndedEvent.type, {
        callId,
        mode: entry.id,
        title: mode.title,
        reason,
        durationSec,
        bookmarks,
        ...(stored ? { transcriptAssetId: stored } : {}),
      });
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
      if (verdict === "abandoned" || voice === null) {
        yield* client.close;
        yield* opts.hungUp;
        return;
      }
      // Cut by a shutdown, the call is still logged; only its hook is skipped.
      const { ended, eventId } = yield* conclude(verdict);
      if (!cut) yield* restore(afterwards(ended, eventId));
    }),
  );
};
