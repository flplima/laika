import {
  Behavior,
  GoogleGenAI,
  Modality,
  type LiveConnectConfig,
  type LiveConnectParameters,
  type LiveServerMessage,
  type Schema,
  type Session,
} from "@google/genai";
import { CALL_INPUT_SAMPLE_RATE } from "@laika/shared/call";
import { Effect, Queue, Stream } from "effect";
import { RealtimeVoiceError } from "../runtime/runtime.errors";
import { geminiParameters } from "./language-model.gemini";
import type {
  RealtimeVoiceAdapter,
  RealtimeVoiceConfig,
  RealtimeVoiceEvent,
  RealtimeVoiceSession,
} from "./realtime-voice.service";

/**
 * Gemini Live (`@google/genai`), a bidirectional WebSocket to the model.
 *
 * What is Gemini's own stays in here:
 *  - A connection lasts about ten minutes. Google announces the end with
 *    `goAway`; the adapter reconnects with the last resumption handle and the
 *    conversation goes on. What is sent meanwhile is held and sent after.
 *  - Client content interrupts the model while it generates, so a silent note
 *    waits for the end of the turn.
 *  - Tools are NON_BLOCKING: the model keeps talking while one runs.
 */

export type GeminiLiveConnection = Pick<
  Session,
  "sendClientContent" | "sendRealtimeInput" | "sendToolResponse" | "close"
>;
export type GeminiLiveConnect = (
  params: LiveConnectParameters,
) => Promise<GeminiLiveConnection>;

const CONNECT_TIMEOUT_MS = 15_000;
const RECONNECT_ATTEMPTS = 3;
const RECONNECT_DELAY_MS = 250;
/** Speech held while reconnecting: 5 s of PCM16. Past that it is dropped. */
const HELD_AUDIO_BYTES = CALL_INPUT_SAMPLE_RATE * 2 * 5;

const liveConfig = (
  config: RealtimeVoiceConfig,
  voiceName: string | undefined,
  handle: string | null,
): LiveConnectConfig => ({
  responseModalities: [Modality.AUDIO],
  systemInstruction: { parts: [{ text: config.system }] },
  ...(voiceName
    ? { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } } }
    : {}),
  inputAudioTranscription: {},
  outputAudioTranscription: {},
  sessionResumption: handle ? { handle } : {},
  // Audio fills the context fast; without this a long call is cut short.
  contextWindowCompression: { slidingWindow: {} },
  ...(config.tools.length > 0
    ? {
        tools: [
          {
            functionDeclarations: config.tools.map((t) => {
              const parameters = geminiParameters(t.parameters);
              return {
                name: t.name,
                description: t.description,
                ...(parameters ? { parameters: parameters as Schema } : {}),
                behavior: Behavior.NON_BLOCKING,
              };
            }),
          },
        ],
      }
    : {}),
});

const messageOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** One conversation, over as many connections as it takes. */
const makeConversation = (opts: {
  readonly model: string;
  readonly voiceName: string | undefined;
  readonly config: RealtimeVoiceConfig;
  readonly connect: GeminiLiveConnect;
  readonly emit: (event: RealtimeVoiceEvent) => void;
}) => {
  let connection: GeminiLiveConnection | null = null;
  /** Which connection is current: callbacks of an older one are ignored. */
  let generation = 0;
  let handle: string | null = null;
  let over = false;
  let speaking = false;
  let goingAway = false;
  let reconnecting = false;
  /** Connections in a row that closed without the model saying anything. */
  let barren = 0;
  let notes: string[] = [];
  let held: Array<(c: GeminiLiveConnection) => void> = [];
  let heldAudio = 0;

  const send = (action: (c: GeminiLiveConnection) => void): void => {
    if (over) return;
    if (!connection) {
      held.push(action);
      return;
    }
    try {
      action(connection);
    } catch (cause) {
      // The socket died under us: its close callback decides what is next.
      console.warn(`[WARN] gemini live: send failed: ${messageOf(cause)}`);
    }
  };

  const flushNotes = (): void => {
    for (const text of notes.splice(0)) {
      send((c) =>
        c.sendClientContent({ turns: [{ role: "user", parts: [{ text }] }], turnComplete: false }),
      );
    }
  };

  const finish = (reason: string): void => {
    if (over) return;
    close();
    opts.emit({ type: "closed", reason });
  };

  const close = (): void => {
    over = true;
    generation++;
    const current = connection;
    connection = null;
    held = [];
    notes = [];
    try {
      current?.close();
    } catch {
      // Already gone.
    }
  };

  const turnEnded = (): void => {
    speaking = false;
    if (goingAway) void reconnect();
    flushNotes();
  };

  const onMessage = (msg: LiveServerMessage): void => {
    const update = msg.sessionResumptionUpdate;
    if (update?.resumable && update.newHandle) handle = update.newHandle;

    for (const call of msg.toolCall?.functionCalls ?? []) {
      barren = 0;
      opts.emit({
        type: "tool_call",
        id: call.id ?? "",
        name: call.name ?? "",
        args: call.args ?? {},
      });
    }

    const content = msg.serverContent;
    if (content) {
      barren = 0;
      if (content.interrupted) {
        opts.emit({ type: "interrupted" });
        turnEnded();
      }
      if (content.inputTranscription?.text) {
        opts.emit({ type: "transcript", speaker: "user", text: content.inputTranscription.text });
      }
      for (const part of content.modelTurn?.parts ?? []) {
        if (!part.inlineData?.data) continue;
        speaking = true;
        opts.emit({
          type: "audio",
          pcm: new Uint8Array(Buffer.from(part.inlineData.data, "base64")),
        });
      }
      if (content.outputTranscription?.text) {
        opts.emit({
          type: "transcript",
          speaker: "assistant",
          text: content.outputTranscription.text,
        });
      }
      if (content.turnComplete) {
        opts.emit({ type: "turn_complete" });
        turnEnded();
      }
    }

    if (msg.goAway) {
      opts.emit({ type: "going_away" });
      goingAway = true;
      // Mid-sentence, let the model finish; the close callback is the backstop.
      if (!speaking) void reconnect();
    }
  };

  const connect = (): Promise<void> => {
    const mine = ++generation;
    const current = () => mine === generation && !over;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let opened = false;
      const fail = (cause: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      };
      const timer = setTimeout(
        () => fail(new Error("the voice model did not answer in time")),
        CONNECT_TIMEOUT_MS,
      );
      opts
        .connect({
          model: opts.model,
          config: liveConfig(opts.config, opts.voiceName, handle),
          callbacks: {
            onmessage: (msg) => {
              if (current()) onMessage(msg);
            },
            // Always followed by a close. The SDK's own connect() never
            // rejects, so before it resolves these two are what fails it.
            onerror: (e) => fail(new Error(e?.message || "connection error")),
            onclose: (e) => {
              const reason = e?.reason || "the connection closed";
              if (!opened) fail(new Error(reason));
              else if (current()) dropped(reason);
            },
          },
        })
        .then((fresh) => {
          if (settled || !current()) {
            fresh.close();
            fail(new Error("the call is over"));
            return;
          }
          settled = true;
          opened = true;
          clearTimeout(timer);
          connection = fresh;
          heldAudio = 0;
          for (const action of held.splice(0)) send(action);
          resolve();
        }, fail);
    });
  };

  const dropped = (reason: string): void => {
    if (!handle || ++barren > RECONNECT_ATTEMPTS) finish(reason);
    else void reconnect();
  };

  const reconnect = async (): Promise<void> => {
    if (over || reconnecting || !handle) return;
    reconnecting = true;
    goingAway = false;
    const old = connection;
    connection = null;
    generation++;
    try {
      old?.close();
    } catch {
      // Already gone.
    }
    if (speaking) {
      // The rest of that turn died with its connection.
      speaking = false;
      opts.emit({ type: "turn_complete" });
      flushNotes();
    }
    let last = "";
    for (let attempt = 0; attempt < RECONNECT_ATTEMPTS && !over; attempt++) {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, RECONNECT_DELAY_MS * 2 ** attempt));
      }
      try {
        await connect();
        reconnecting = false;
        return;
      } catch (cause) {
        last = messageOf(cause);
      }
    }
    reconnecting = false;
    finish(`could not resume: ${last}`);
  };

  return {
    connect,
    close,
    sendAudio: (pcm: Uint8Array): void => {
      if (!connection) {
        if (heldAudio + pcm.byteLength > HELD_AUDIO_BYTES) return;
        heldAudio += pcm.byteLength;
      }
      const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString("base64");
      send((c) =>
        c.sendRealtimeInput({
          audio: { data, mimeType: `audio/pcm;rate=${CALL_INPUT_SAMPLE_RATE}` },
        }),
      );
    },
    pauseAudio: (): void => send((c) => c.sendRealtimeInput({ audioStreamEnd: true })),
    sendNote: (text: string): void => {
      notes.push(text);
      if (!speaking) flushNotes();
    },
    interrupt: (text: string): void => {
      notes.push(text);
      flushNotes();
    },
    sendText: (text: string): void => {
      flushNotes();
      send((c) =>
        c.sendClientContent({ turns: [{ role: "user", parts: [{ text }] }], turnComplete: true }),
      );
    },
    sendToolResult: (id: string, name: string, response: Record<string, unknown>): void =>
      send((c) => c.sendToolResponse({ functionResponses: [{ id, name, response }] })),
  };
};

export const makeGeminiRealtimeVoice = (opts: {
  readonly apiKey: string;
  readonly model: string;
  readonly voiceName?: string | undefined;
  /** Tests stand in for Google here. */
  readonly connect?: GeminiLiveConnect;
}): RealtimeVoiceAdapter => {
  const connect: GeminiLiveConnect =
    opts.connect ??
    ((params) =>
      new GoogleGenAI({
        apiKey: opts.apiKey,
        httpOptions: { apiVersion: "v1beta" },
      }).live.connect(params));
  // The key travels in the socket's URL, so an error could quote it.
  const redact = (text: string) => text.replaceAll(opts.apiKey, "[key]");

  return {
    id: `gemini:${opts.model}`,
    open: (config) =>
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<RealtimeVoiceEvent>();
        const talk = yield* Effect.acquireRelease(
          Effect.sync(() =>
            makeConversation({
              model: opts.model,
              voiceName: opts.voiceName,
              config,
              connect,
              emit: (event) => {
                Queue.offerUnsafe(
                  queue,
                  event.type === "closed" ? { ...event, reason: redact(event.reason) } : event,
                );
              },
            }),
          ),
          (t) => Effect.sync(t.close),
        );
        yield* Effect.tryPromise({
          try: () => talk.connect(),
          catch: (cause) =>
            new RealtimeVoiceError({ message: `Gemini Live: ${redact(messageOf(cause))}` }),
        });
        const session: RealtimeVoiceSession = {
          events: Stream.fromQueue(queue),
          sendAudio: (pcm) => Effect.sync(() => talk.sendAudio(pcm)),
          pauseAudio: Effect.sync(talk.pauseAudio),
          sendNote: (text) => Effect.sync(() => talk.sendNote(text)),
          interrupt: (text) => Effect.sync(() => talk.interrupt(text)),
          sendText: (text) => Effect.sync(() => talk.sendText(text)),
          sendToolResult: (r) =>
            Effect.sync(() =>
              talk.sendToolResult(
                r.id,
                r.name,
                "error" in r ? { error: r.error } : { output: r.output },
              ),
            ),
          close: Effect.sync(talk.close),
        };
        return session;
      }),
  };
};
