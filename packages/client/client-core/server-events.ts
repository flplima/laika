import { APPROVAL_STREAM_EVENT_TYPES } from "@laika/shared/approvals";
import {
  ServerConnectionEstablishedEvent,
  MessageReceivedFromServerEvent,
  AiStreamingEvent,
  AiThinkingEvent,
  ServerInitializedClientEvent,
  ServerReplayStartedEvent,
  ServerConnectionLostEvent,
  NewUserMessageEvent,
  MessageActionSelectedLocalEvent,
  CancelPendingQuestionEvent,
  SelectPromptButtonEvent,
  CancelThreadEvent,
  CancelThreadFollowupEvent,
  SendThreadMessageEvent,
  ThreadEventReceivedEvent,
  ApprovalsChangedEvent,
} from "./local-events";
import {
  CallEndedEvent,
  MessageActionSelectedEvent,
  MessageCreatedEvent,
  THREAD_APP_JOB_EVENT_TYPES,
  THREAD_EVENT_TYPES,
  ThreadCancelRequestedEvent,
  ThreadMessageSentEvent,
} from "@laika/shared/events";
import type { BaseEventJSON } from "@laika/shared/base-event.class";
import { isUuidV7 } from "@laika/shared/uuid-v7";
import { callCardMessage } from "./call-card";
import { promptOfMetadata } from "./message-prompt";
import { FOLLOWUP_CANCEL_REQUESTED } from "./thread-followups";

/**
 * The native iOS shell's module bridge, used below to POST through the Swift
 * SSE module when it exists.
 *
 * Declared locally so this file remains
 * shared by every client, and only `mobile-app` has those types installed. The
 * shape is narrowed to the one call this file makes, and every use is guarded
 * by `typeof NativeModules !== "undefined"` so the web builds simply take the
 * `fetch` branch.
 */
declare const NativeModules:
  | {
      SSE?: {
        post?(url: string, body: string, callback: (res: unknown) => void): void;
      };
    }
  | undefined;

/** Handle to an open SSE stream (whatever the transport). */
export interface EventStreamHandle {
  close(): void;
}

export interface EventStreamHandlers {
  /** Connection is up (headers flushed / stream opened). */
  onOpen(): void;
  /** One named SSE frame: `event: <name>\ndata: <json>` (comments never reach here). */
  onEvent(name: string, data: string): void;
  /** Stream failed or ended while still wanted. */
  onError(error: unknown): void;
}

export type OpenEventStream = (
  url: string,
  handlers: EventStreamHandlers,
) => EventStreamHandle;

/**
 * Platform services injected by each client:
 *  - web: localStorage cursor, IndexedDB event logger, streaming-fetch transport
 *  - ios: native KV cursor, NativeModules.SSE transport
 */
export interface ServerEventsDeps {
  /** The API base of the server in use; a getter where the choice can change. */
  readonly apiBaseUrl: string;
  getClientId(): string;
  /** Persisted `since` cursor (survives restarts; load-bearing for reconnect). */
  cursor: {
    get(): string | null;
    set(id: string): void;
  };
  /**
   * The `node` name of the server `apiBaseUrl` points at, when known (the
   * server directory learns it from `/health` with two or more servers).
   */
  currentNode?(): string | null;
  /**
   * Per-server cursor: the last `seq` seen from each node. With the current
   * node's seq known, a (re)connect asks for `?node=<node>&after=<seq>`.
   */
  seqCursor?: SeqCursor;
  /** Optional observability mirror (web: IndexedDB event log). */
  logEvent?(event: BaseEventJSON<unknown>): void;
  /** SSE transport; defaults to a streaming-fetch frame parser. */
  openStream?: OpenEventStream;
}

/** The last `seq` seen from each server, by node name. */
export interface SeqCursor {
  get(node: string): number | null;
  set(node: string, seq: number): void;
}

/**
 * State shared by every connection one `ServerEvents` service opens: which
 * server the last one talked to and the ids already delivered, so a switch
 * to another server neither misses nor repeats an event.
 */
export interface ConnectionMemory {
  lastBaseUrl: string | null;
  readonly seenIds: Set<string>;
}

/** An id that can be a reconnect cursor: a UUIDv7, as every logged event has. */
const isCursorId = (id: unknown): id is string =>
  typeof id === "string" && isUuidV7(id);

/** A stored cursor, or null when it is not one (an old build stored junk). */
const cursorOrNull = (id: unknown): string | null => (isCursorId(id) ? id : null);

/**
 * How far back a first connection to a server we have no `seq` for asks,
 * before the id cursor: events replicated late can carry older ids. The
 * overlap is dropped by id.
 */
export const SWITCH_REWIND_MS = 10 * 60 * 1000;

/**
 * A UUIDv7 `ms` earlier (its 48-bit timestamp moved back, the rest zeroed),
 * as a `since` cursor. Anything that is not a UUIDv7 comes back unchanged.
 */
export const rewindUuidV7 = (id: string, ms: number): string => {
  const hex = id.replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/i.test(hex) || hex[12] !== "7") return id;
  const at = Math.max(0, parseInt(hex.slice(0, 12), 16) - ms);
  const t = at.toString(16).padStart(12, "0");
  return `${t.slice(0, 8)}-${t.slice(8, 12)}-7000-8000-000000000000`;
};

/**
 * POST a local event to /api/events, translated to its wire form. Only the
 * events the api allowlists from clients (CLIENT_EMITTABLE) translate; any
 * other event is ignored. Rejects on a transport or HTTP failure — the caller
 * decides what a failed post means (the app machine treats it as a lost
 * connection).
 */
export async function postLocalEvent(
  localEvent: { type: string; id: string; causationId?: string | null; data: any },
  deps: Pick<ServerEventsDeps, "apiBaseUrl" | "getClientId">,
): Promise<void> {
  // Translate local NewUserMessageEvent into the wire MessageCreatedEvent
  // that the api allowlists (CLIENT_EMITTABLE).
  let wireEvent: BaseEventJSON | null = null;

  if (localEvent.type === NewUserMessageEvent.type) {
    const attachments = localEvent.data.attachments;
    const isSecret = Boolean(localEvent.data.secret);
    wireEvent = {
      id: localEvent.data.messageId,
      type: MessageCreatedEvent.type,
      causationId: localEvent.causationId ?? null,
      timestamp: Date.now(),
      source: "client",
      data: {
        // Secret messages carry the REAL value on the wire (the server masks
        // it to "******" before persisting); everything else is plain text.
        content: localEvent.data.content,
        clientId: deps.getClientId(),
        role: "user",
        type: isSecret ? "secret" : "text",
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        ...(localEvent.data.intent ? { intent: localEvent.data.intent } : {}),
      },
    };
  }

  if (localEvent.type === CancelPendingQuestionEvent.type) {
    // Dismiss the pending action-button question server-side: post the same
    // MessageActionSelectedEvent the server would, with selected: null.
    wireEvent = {
      id: localEvent.id,
      type: MessageActionSelectedEvent.type,
      causationId: localEvent.causationId ?? null,
      timestamp: Date.now(),
      source: "client",
      data: {
        messageId: localEvent.data.messageId,
        selected: null,
      },
    };
  }

  if (localEvent.type === SelectPromptButtonEvent.type) {
    // A button of an exact prompt, answered by name (message-prompt.ts).
    wireEvent = {
      id: localEvent.id,
      type: MessageActionSelectedEvent.type,
      causationId: localEvent.causationId ?? null,
      timestamp: Date.now(),
      source: "client",
      data: {
        messageId: localEvent.data.messageId,
        selected: localEvent.data.selected,
        ...(localEvent.data.buttonId ? { buttonId: localEvent.data.buttonId } : {}),
        // A typed answer: `{ messageId, selected: null, text }`, no button.
        ...(localEvent.data.text ? { text: localEvent.data.text } : {}),
      },
    };
  }

  if (localEvent.type === CancelThreadEvent.type) {
    wireEvent = {
      id: localEvent.id,
      type: ThreadCancelRequestedEvent.type,
      causationId: localEvent.causationId ?? null,
      timestamp: Date.now(),
      source: "client",
      data: { threadId: localEvent.data.threadId },
    };
  }

  if (localEvent.type === CancelThreadFollowupEvent.type) {
    wireEvent = {
      id: localEvent.id,
      type: FOLLOWUP_CANCEL_REQUESTED,
      causationId: localEvent.causationId ?? null,
      timestamp: Date.now(),
      source: "client",
      data: { followupId: localEvent.data.followupId },
    };
  }

  if (localEvent.type === SendThreadMessageEvent.type) {
    wireEvent = {
      id: localEvent.id,
      type: ThreadMessageSentEvent.type,
      causationId: localEvent.causationId ?? null,
      timestamp: Date.now(),
      source: "client",
      data: {
        threadId: localEvent.data.threadId,
        content: localEvent.data.content,
        clientId: deps.getClientId(),
      },
    };
  }

  if (!wireEvent) return;

  const url = `${deps.apiBaseUrl}/events`;
  const bodyStr = JSON.stringify(wireEvent);
  // Keep the module object and call `post` as a method — a detached
  // function reference would lose `this` on the native bridge.
  const nativeSse =
    typeof NativeModules !== "undefined" ? NativeModules?.SSE : undefined;

  if (typeof nativeSse?.post === "function") {
    await new Promise<void>((resolve, reject) => {
      nativeSse.post!(url, bodyStr, (res: unknown) => {
        if (res !== null && res !== undefined) resolve();
        else reject(new Error("Native POST /events failed"));
      });
    });
  } else {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: bodyStr,
    });
    if (!res.ok) {
      throw new Error(`POST /api/events failed: ${res.status}`);
    }
  }
}

/**
 * Client for the api event log's SSE side:
 *
 *   - GET  /api/events?since=<id> as SSE for replay + live tail
 *
 * (Posting is {@link postLocalEvent}, which needs no connection state.)
 *
 * The server sends frames in standard SSE format:
 *   event: <name>\n
 *   data: <json>\n\n
 *
 * Plus a one-shot `event: live` once it's done replaying history.
 */
export class ServerEventsConnection {
  private onEvent: (event: any) => void;
  private deps: ServerEventsDeps;
  private lastSeenId: string | null = null;
  /**
   * The call invitations and prompt cards this connection delivered, newest
   * last, so their answer can be delivered with them (see
   * `MessageActionSelectedEvent`).
   */
  private readonly invites = new Map<string, Record<string, unknown>>();
  private stream: EventStreamHandle | null = null;
  private closed = false;
  private readonly memory: ConnectionMemory;
  /** The server this connection talks to: its base and node name. */
  private baseUrl: string | null = null;
  private node: string | null = null;
  /** Opened on another server than the last connection: drop repeats. */
  private dedup = false;
  /**
   * Events are arriving in this server's `seq` order: the replay was asked
   * for with `after`, or it is over. A `since` replay comes in id order, where
   * an event replicated late has an old id and a high seq: recording that
   * seq and then losing the stream would skip everything in between.
   */
  private seqOrdered = false;
  /** The highest seq of the replay so far, recorded once the replay is over. */
  private pendingSeq: number | null = null;

  constructor(
    onEvent: (event: any) => void,
    deps: ServerEventsDeps,
    memory: ConnectionMemory = { lastBaseUrl: null, seenIds: new Set() },
  ) {
    this.onEvent = onEvent;
    this.deps = deps;
    this.memory = memory;
    this.lastSeenId = cursorOrNull(deps.cursor.get());
  }

  connect(lastMessageId?: string | number | null): void {
    try {
      this.connectUnsafe(lastMessageId);
    } catch {
      // Parity with the old async connect(): any synchronous failure while
      // opening (e.g. platform APIs gone during teardown) degrades to a
      // connection-lost signal instead of crashing the actor.
      if (!this.closed) this.dispatch(new ServerConnectionLostEvent({}));
    }
  }

  private connectUnsafe(lastMessageId?: string | number | null): void {
    const params = new URLSearchParams();
    const baseUrl = this.deps.apiBaseUrl;
    const node = this.deps.currentNode?.() ?? null;
    const after = node !== null ? (this.deps.seqCursor?.get(node) ?? null) : null;
    // A different server than the last connection's: drop what was already
    // delivered, and with no seq for it, ask from a little before the id
    // cursor (late-replicated events carry older ids).
    const switched =
      this.memory.lastBaseUrl !== null && this.memory.lastBaseUrl !== baseUrl;
    this.memory.lastBaseUrl = baseUrl;
    this.baseUrl = baseUrl;
    this.node = node;
    this.dedup = switched;
    this.seqOrdered = node !== null && after !== null;
    this.pendingSeq = null;
    // Prefer the persisted cursor; lastMessageId is only the legacy fallback.
    let since =
      this.lastSeenId ?? cursorOrNull(lastMessageId ? String(lastMessageId) : null);
    if (since && switched && after === null) {
      since = rewindUuidV7(since, SWITCH_REWIND_MS);
    }
    if (since) params.set("since", since);
    // The server's own order, when we know where we stopped on it. `since`
    // stays as the fallback for a server that does not know the node.
    if (node !== null && after !== null) {
      params.set("node", node);
      params.set("after", String(after));
    }
    params.set("clientId", this.deps.getClientId());
    const query = params.toString();
    const url = `${baseUrl}/events${query ? `?${query}` : ""}`;

    // A reconnect must not stack a second live stream on top of the first:
    // both would deliver every event, and the old one would keep its socket.
    this.stream?.close();
    const openStream = this.deps.openStream ?? openFetchEventStream;
    this.stream = openStream(url, {
      onOpen: () => this.dispatch(new ServerConnectionEstablishedEvent({})),
      onEvent: (name, data) => this.handleEvent(name, data),
      onError: () => {
        if (!this.closed) this.dispatch(new ServerConnectionLostEvent({}));
      },
    });
  }

  disconnect(): void {
    this.closed = true;
    this.stream?.close();
  }

  private handleEvent(eventName: string, dataLine: string): void {
    if (!dataLine) return;

    let payload: any;
    try {
      payload = JSON.parse(dataLine);
    } catch {
      return;
    }

    if (eventName === "replay") {
      // How many events are about to arrive, so the UI can show progress
      // instead of painting each one as it lands.
      this.dispatch(
        new ServerReplayStartedEvent({ total: Number(payload?.total) || 0 }),
      );
      return;
    }
    if (eventName === "live") {
      this.seqOrdered = true;
      const replayed = this.pendingSeq;
      this.pendingSeq = null;
      if (replayed !== null) this.recordSeq(replayed);
      // Mark that we caught up; the server has already streamed history.
      this.dispatch(
        new ServerInitializedClientEvent({ serverTimestamp: Date.now() }),
      );
      return;
    }
    if (eventName !== "event") return;

    const event = payload as BaseEventJSON<any> & {
      readonly origin?: unknown;
      readonly seq?: unknown;
    };
    // Only an event from the log moves the reconnect cursor: one with a
    // UUIDv7 id. ThinkingEvent and MessageStreamEvent are broadcast-only and
    // their ids can be lower than already-seen events; other broadcast frames
    // carry no id at all, and storing that would leave the text "undefined"
    // as the cursor.
    if (
      event.type !== "ThinkingEvent" &&
      event.type !== "MessageStreamEvent" &&
      isCursorId(event.id)
    ) {
      this.recordSeq(event.seq);
      const repeat = this.memory.seenIds.has(event.id);
      this.memory.seenIds.add(event.id);
      // After a switch the new server may resend what the old one delivered.
      if (repeat && this.dedup) return;
      // A rewound replay must not move the id cursor backwards.
      if (!this.lastSeenId || event.id > this.lastSeenId || !this.dedup) {
        this.lastSeenId = event.id;
        try {
          this.deps.cursor.set(event.id);
        } catch {
          /* noop */
        }
      }
    }

    try {
      this.deps.logEvent?.(event);
    } catch {
      /* noop */
    }

    this.translate(event);
  }

  /** Remember this server's `seq` (an old server sends none). */
  private recordSeq(seq: unknown): void {
    if (typeof seq !== "number" || !Number.isFinite(seq)) return;
    if (!this.seqOrdered) {
      this.pendingSeq = Math.max(this.pendingSeq ?? seq, seq);
      return;
    }
    // The node may only be learnt after connecting (the first /health).
    const node =
      this.node ??
      (this.deps.apiBaseUrl === this.baseUrl
        ? (this.deps.currentNode?.() ?? null)
        : null);
    if (node === null) return;
    this.node = node;
    // A `since` replay comes in id order, not seq order: keep the highest.
    const known = this.deps.seqCursor?.get(node) ?? null;
    if (known !== null && known >= seq) return;
    try {
      this.deps.seqCursor?.set(node, seq);
    } catch {
      /* noop */
    }
  }

  private translate(event: BaseEventJSON<any>): void {
    // A call's or a rule's event: an open Approvals sheet refreshes.
    if (APPROVAL_STREAM_EVENT_TYPES.has(event.type)) {
      this.dispatch(new ApprovalsChangedEvent({}));
      return;
    }
    // A thread's events, and the two job events its card draws (a wait, a
    // progress line).
    if (THREAD_EVENT_TYPES.has(event.type) || THREAD_APP_JOB_EVENT_TYPES.has(event.type)) {
      this.dispatch(
        new ThreadEventReceivedEvent(
          {
            eventId: event.id,
            eventType: event.type,
            timestamp: event.timestamp,
            data: event.data,
          },
          { causationId: event.causationId ?? undefined },
        ),
      );
      return;
    }
    switch (event.type) {
      case MessageCreatedEvent.type: {
        const data = event.data ?? {};
        // Action buttons travel in `data.actions`; fold them into the local
        // message metadata (with the initial unanswered state) so ChatMessage
        // can render them. A later MessageActionSelectedEvent updates this.
        // Build the local message metadata by layering action-button state and
        // attachments onto any metadata the server already sent. Both ride in
        // the single metadata JSON string the client persists + renders from.
        const hasActions =
          Array.isArray(data.actions) && data.actions.length > 0;
        const hasAttachments =
          Array.isArray(data.attachments) && data.attachments.length > 0;
        let metaObj: Record<string, unknown> | null = null;
        if (data.metadata) {
          if (typeof data.metadata === "string") {
            try {
              metaObj = JSON.parse(data.metadata);
            } catch {
              metaObj = null;
            }
          } else {
            metaObj = data.metadata as Record<string, unknown>;
          }
        }
        // A prompt can come without `actions` (an approval's: a client that
        // knows no cards then shows only the text, and no bar whose typed
        // label the server would not count).
        const hasPrompt =
          typeof data.prompt === "object" && data.prompt !== null;
        if (hasActions) {
          metaObj = {
            ...(metaObj ?? {}),
            actions: data.actions,
            answered: false,
            selected: null,
          };
        } else if (hasPrompt) {
          metaObj = { ...(metaObj ?? {}), answered: false, selected: null };
        }
        if (hasAttachments) {
          metaObj = { ...(metaObj ?? {}), attachments: data.attachments };
        }
        // What the message asks rides beside its buttons, as the server
        // sent it: enough for `promptOf` on the stored message
        // (message-prompt.ts). An old server sends no `prompt`: it is
        // derived from `callInvite` or `actions`.
        if (hasActions || hasPrompt) {
          metaObj = {
            ...(metaObj ?? {}),
            ...(data.prompt && typeof data.prompt === "object"
              ? { prompt: data.prompt }
              : {}),
            ...(data.callInvite && typeof data.callInvite === "object"
              ? { callInvite: data.callInvite }
              : {}),
            ...(typeof data.answerTimeoutMs === "number"
              ? { answerTimeoutMs: data.answerTimeoutMs }
              : {}),
          };
        }
        const metadata = metaObj ? JSON.stringify(metaObj) : undefined;
        // The event id IS the message id (per shared/events.ts).
        const message = {
          id: event.id,
          type: data.type ?? "text",
          content: data.content,
          role: data.role,
          createdAt: new Date(event.timestamp).toISOString(),
          metadata,
        };
        // A prompt whose answer the transcript shows is kept, so its answer
        // in a replay can come back with it (below): one that outlives a
        // reload (an invitation), and one drawn as a card
        // (`capturesComposer: false`), which says how it was answered.
        const asked = metaObj ? promptOfMetadata(metaObj) : null;
        if (asked && (asked.answerableAfterReload || !asked.capturesComposer)) {
          this.invites.set(message.id, message);
          if (this.invites.size > 50) {
            this.invites.delete(this.invites.keys().next().value!);
          }
        }
        this.dispatch(
          new MessageReceivedFromServerEvent(
            { message },
            { causationId: event.causationId ?? undefined },
          ),
        );
        return;
      }
      case CallEndedEvent.type: {
        // A finished call is a message of the chat: stored, paged and replayed
        // like one.
        this.dispatch(
          new MessageReceivedFromServerEvent(
            { message: callCardMessage(event) },
            { causationId: event.causationId ?? undefined },
          ),
        );
        return;
      }
      case MessageActionSelectedEvent.type: {
        // A replay brings an invitation and its answer back to back, and the
        // answer can reach the chat before the invitation is stored: it
        // would be lost, and the invitation shown open (or missed). So the
        // invitation comes again, answered, to be stored that way.
        const invite = this.invites.get(String(event.data?.messageId));
        // A typed answer (a card's field, or a thread's sheet) is kept too.
        const text =
          typeof event.data?.text === "string" && event.data.text.trim()
            ? event.data.text
            : undefined;
        if (invite && typeof invite.metadata === "string") {
          const answered = {
            ...invite,
            metadata: JSON.stringify({
              ...JSON.parse(invite.metadata),
              answered: true,
              selected: event.data?.selected ?? null,
              ...(text ? { answeredText: text } : {}),
            }),
          };
          this.invites.set(String(invite.id), answered);
          this.dispatch(
            new MessageReceivedFromServerEvent(
              { message: answered },
              { causationId: event.causationId ?? undefined },
            ),
          );
        }
        this.dispatch(
          new MessageActionSelectedLocalEvent(
            {
              messageId: event.data?.messageId,
              selected: event.data?.selected ?? null,
              ...(text ? { text } : {}),
            },
            { causationId: event.causationId ?? undefined },
          ),
        );
        return;
      }
      case "ThinkingEvent": {
        this.dispatch(
          new AiThinkingEvent(
            { thinking: typeof event.data === "string" ? event.data : null },
            { causationId: event.causationId ?? undefined },
          ),
        );
        return;
      }
      case "MessageStreamEvent": {
        this.dispatch(
          new AiStreamingEvent(
            { text: typeof event.data?.text === "string" ? event.data.text : "" },
            { causationId: event.causationId ?? undefined },
          ),
        );
        return;
      }
      default:
        // Other events (IntentionMatched, IntentionUnknown, CronFired, …) are
        // not relevant to the UI yet — drop silently.
        return;
    }
  }

  private dispatch(event: any): void {
    this.onEvent({
      type: event.type,
      id: event.id,
      causationId: event.causationId,
      timestamp: event.timestamp,
      data: event.data,
    });
  }
}

/**
 * Default SSE transport: streaming fetch + hand-rolled frame parser. Works in
 * browsers; on native iOS the client injects a `NativeModules.SSE`-based transport instead.
 */
export const openFetchEventStream: OpenEventStream = (url, handlers) => {
  const abortController = new AbortController();

  void (async () => {
    try {
      const res = await fetch(url, {
        method: "GET",
        headers: { Accept: "text/event-stream" },
        signal: abortController.signal,
      });

      if (!res.ok || !res.body) {
        throw new Error(`SSE connect failed: ${res.status}`);
      }

      // The api opens the SSE immediately, so this is a good signal that
      // the connection is up.
      handlers.onOpen();

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";

      while (!abortController.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });

        let idx: number;
        // SSE frames are separated by a blank line ("\n\n").
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);

          let eventName = "message";
          let dataLine = "";
          for (const line of frame.split("\n")) {
            if (line.startsWith("event:")) eventName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLine += line.slice(5).trim();
          }
          if (dataLine) handlers.onEvent(eventName, dataLine);
        }
      }
      throw new Error("SSE stream ended");
    } catch (err) {
      if (abortController.signal.aborted) return;
      handlers.onError(err);
    }
  })();

  return { close: () => abortController.abort() };
};
