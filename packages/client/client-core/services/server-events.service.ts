/**
 * The server as an Effect service: the `/api/events` SSE stream in, the
 * client-emittable events out, plus the request/response helpers (draft
 * classification, attachment documents, the drawer's plugin panels). A client supplies its
 * transport and cursor as `ServerEventsDeps`; `ServerEvents.layer(deps)`
 * turns them into the service.
 *
 * The stream carries the domain events `ServerEventsConnection` produces,
 * not any renderer's messages: each UI layer maps them itself.
 */

import { Context, Effect, Layer, Queue, Schema, Stream } from "effect";

import type { Attachment } from "@laika/shared/events";
import {
  SIDEBAR_PANEL_MAX_ROWS,
  type SidebarPanel,
  type SidebarPanelsResponse,
} from "@laika/shared/sidebar";
import { classifyDraft as fetchClassifyDraft } from "../classify";
import { documentForSheet, sheetErrorText } from "../server-link";
import {
  CancelPendingQuestionEvent,
  SelectPromptButtonEvent,
  CancelThreadEvent,
  CancelThreadFollowupEvent,
  SendThreadMessageEvent,
  NewUserMessageEvent,
  type AiThinkingEvent,
  type MessageActionSelectedLocalEvent,
  type MessageReceivedFromServerEvent,
  type ServerConnectionEstablishedEvent,
  type ServerConnectionLostEvent,
  type ServerInitializedClientEvent,
  type ServerReplayStartedEvent,
  type ThreadEventReceivedEvent,
} from "../local-events";
import {
  postLocalEvent,
  ServerEventsConnection,
  type ConnectionMemory,
  type ServerEventsDeps,
} from "../server-events";
import {
  SidebarPanelSchema,
  type ClassifyResult,
  type QueuedMessage,
  type SidebarPanelValue,
} from "./chat-data.schema";

/** An event as `ServerEventsConnection` hands it out: plain data, no methods. */
type Plain<E extends ServerEventFields> = Pick<E, keyof ServerEventFields>;
interface ServerEventFields {
  readonly type: string;
  readonly id: string;
  readonly causationId: string | null;
  readonly timestamp: number;
  readonly data: unknown;
}

/** Every event the SSE connection emits. */
export type ServerEvent =
  | Plain<ServerConnectionEstablishedEvent>
  | Plain<ServerConnectionLostEvent>
  | Plain<ServerReplayStartedEvent>
  | Plain<ServerInitializedClientEvent>
  | Plain<MessageReceivedFromServerEvent>
  | Plain<MessageActionSelectedLocalEvent>
  | Plain<AiThinkingEvent>
  | Plain<ThreadEventReceivedEvent>;

/** What `postMessage` sends: a queued user message, with optional attachments. */
export type OutgoingMessage = Pick<
  QueuedMessage,
  "messageId" | "content" | "causationId" | "secret" | "intent"
> & { readonly attachments?: ReadonlyArray<Attachment> };

/** Attachment documents are cut at this many characters. */
const MAX_DOCUMENT_CHARS = 20000;

const toError = (e: unknown): Error => new Error(e instanceof Error ? e.message : String(e));

export class ServerEvents extends Context.Service<
  ServerEvents,
  {
    /** One SSE connection as a stream of events. Closing the stream closes it. */
    readonly events: (
      lastMessageId: string | null,
    ) => Stream.Stream<ServerEvent>;
    readonly postMessage: (message: OutgoingMessage) => Effect.Effect<void, Error>;
    /** Dismiss the pending question on `messageId` (posted as selected: null). */
    readonly postCancellation: (messageId: string) => Effect.Effect<void, Error>;
    /**
     * Answer the prompt on `messageId` with one of its buttons, by name
     * (`MessageActionSelectedEvent` with `selected` and `buttonId`), or with
     * a typed answer (`selected: null` and `text`, no `buttonId`).
     */
    readonly postSelection: (answer: {
      readonly messageId: string;
      readonly selected: string | null;
      readonly buttonId?: string;
      readonly text?: string;
    }) => Effect.Effect<void, Error>;
    /** Ask the server to stop an agent thread (the ✕ on its card). */
    readonly postThreadCancel: (threadId: string) => Effect.Effect<void, Error>;
    /** Ask the server to cancel a thread's follow-up (its ✕ in the sheet). */
    readonly postFollowupCancel: (
      followupId: string,
    ) => Effect.Effect<void, Error>;
    /**
     * Write to an agent thread (its sheet's composer), posted as a
     * `ThreadMessageSentEvent` whose id is `messageId`.
     */
    readonly postThreadMessage: (message: {
      readonly messageId: string;
      readonly threadId: string;
      readonly content: string;
    }) => Effect.Effect<void, Error>;
    readonly classifyDraft: (text: string) => Effect.Effect<ClassifyResult>;
    /** The text of an attachment document, resolved against the api origin. */
    readonly fetchDocument: (url: string) => Effect.Effect<string, Error>;
    /**
     * The plugins' panels for the drawer (`GET <base>/sidebar`). Never
     * fails: an error, a 404 from an older server or a malformed answer is
     * no panels.
     */
    readonly fetchSidebarPanels: () => Effect.Effect<
      ReadonlyArray<SidebarPanelValue>
    >;
    /** The API base in use now (a voice message uploads there). */
    readonly apiBaseUrl: () => string;
  }
>()("@laika/client/ServerEvents") {
  static layer(deps: ServerEventsDeps): Layer.Layer<ServerEvents> {
    return Layer.sync(ServerEvents, () => {
      // Every (re)connect opens a fresh connection, so the resume point must
      // outlive any one of them. Remember it here as well as in the platform
      // cursor: on web that cursor is deliberately a no-op (full replay on
      // reload), but a reconnect within one session should still resume.
      let lastSeen: string | null = null;
      // The same for the per-server seq cursor, and for which server the last
      // connection used and what it delivered (a switch drops repeats).
      const seqs = new Map<string, number>();
      const memory: ConnectionMemory = { lastBaseUrl: null, seenIds: new Set() };
      const live: ServerEventsDeps = {
        get apiBaseUrl() {
          return deps.apiBaseUrl;
        },
        getClientId: () => deps.getClientId(),
        cursor: {
          get: () => lastSeen ?? deps.cursor.get(),
          set: (id) => {
            lastSeen = id;
            deps.cursor.set(id);
          },
        },
        currentNode: () => deps.currentNode?.() ?? null,
        seqCursor: {
          get: (node) => seqs.get(node) ?? deps.seqCursor?.get(node) ?? null,
          set: (node, seq) => {
            seqs.set(node, seq);
            deps.seqCursor?.set(node, seq);
          },
        },
        logEvent: deps.logEvent,
        openStream: deps.openStream,
      };

      const post = (event: Parameters<typeof postLocalEvent>[0]) =>
        Effect.tryPromise({
          try: () => postLocalEvent(event, live),
          catch: toError,
        });

      return {
        events: (lastMessageId) =>
          Stream.callback<ServerEvent>((queue) =>
            Effect.acquireRelease(
              Effect.sync(() => {
                const connection = new ServerEventsConnection(
                  (event: ServerEvent) => Queue.offerUnsafe(queue, event),
                  live,
                  memory,
                );
                connection.connect(lastMessageId);
                return connection;
              }),
              (connection) => Effect.sync(() => connection.disconnect()),
            ),
          ),

        postMessage: (message) =>
          post(
            new NewUserMessageEvent(
              {
                messageId: message.messageId,
                content: message.content,
                ...(message.attachments
                  ? { attachments: [...message.attachments] }
                  : {}),
                secret: message.secret,
                intent: message.intent,
              },
              { causationId: message.causationId },
            ),
          ),

        postCancellation: (messageId) =>
          post(new CancelPendingQuestionEvent({ messageId })),
        postSelection: ({ messageId, selected, buttonId, text }) =>
          post(
            new SelectPromptButtonEvent(
              {
                messageId,
                selected,
                ...(buttonId ? { buttonId } : {}),
                ...(text ? { text } : {}),
              },
              { causationId: messageId },
            ),
          ),

        postThreadCancel: (threadId) =>
          post(new CancelThreadEvent({ threadId })),
        postFollowupCancel: (followupId) =>
          post(new CancelThreadFollowupEvent({ followupId })),

        postThreadMessage: ({ messageId, threadId, content }) =>
          post(
            new SendThreadMessageEvent({ threadId, content }, { id: messageId }),
          ),

        apiBaseUrl: () => live.apiBaseUrl,

        classifyDraft: (text) =>
          Effect.promise(() => fetchClassifyDraft(live.apiBaseUrl, text)),

        fetchSidebarPanels: () =>
          Effect.promise(() => fetchSidebarPanels(live.apiBaseUrl)),

        fetchDocument: (url) =>
          Effect.tryPromise({
            try: async () => {
              const res = await fetch(resolveDocumentUrl(url, live.apiBaseUrl));
              if (!res.ok) {
                throw new Error(sheetErrorText(res.status));
              }
              // A call transcript reads as turns, other JSON pretty-printed;
              // an image or a PDF cannot be shown.
              const shown = documentForSheet(
                await res.text(),
                res.headers?.get?.("content-type") ?? null,
              );
              if (shown instanceof Error) throw shown;
              const text = shown;
              return text.length > MAX_DOCUMENT_CHARS
                ? `${text.slice(0, MAX_DOCUMENT_CHARS)}\n\n---\n\n_Truncated at ${MAX_DOCUMENT_CHARS.toLocaleString()} of ${text.length.toLocaleString()} characters._`
                : text;
            },
            catch: toError,
          }),
      };
    });
  }
}

const isSidebarPanel = Schema.is(SidebarPanelSchema);

/**
 * `GET <base>/sidebar`'s panels, the well-formed ones, each cut at
 * `SIDEBAR_PANEL_MAX_ROWS`. Anything that goes wrong is no panels.
 */
export const fetchSidebarPanels = async (
  apiBaseUrl: string,
): Promise<ReadonlyArray<SidebarPanelValue>> => {
  try {
    const res = await fetch(`${apiBaseUrl}/sidebar`);
    if (!res.ok) return [];
    return sidebarPanelsOf(await res.json());
  } catch {
    return [];
  }
};

/** The panels of a `SidebarPanelsResponse`, dropping any that do not parse. */
export const sidebarPanelsOf = (body: unknown): ReadonlyArray<SidebarPanelValue> => {
  const panels = (body as Partial<SidebarPanelsResponse> | null)?.panels;
  if (!Array.isArray(panels)) return [];
  return panels
    .filter((panel: unknown): panel is SidebarPanel => isSidebarPanel(panel))
    .map((panel) => ({
      plugin: panel.plugin,
      title: panel.title,
      rows: panel.rows.slice(0, SIDEBAR_PANEL_MAX_ROWS).map((row) => ({
        id: row.id,
        title: row.title,
        detail: row.detail,
        dot: row.dot,
        ...(row.send !== undefined ? { send: row.send } : {}),
      })),
    }));
};

/** An absolute URL stays; a relative one hangs off the api's origin. */
const resolveDocumentUrl = (url: string, apiBaseUrl: string): string => {
  if (/^https?:\/\//.test(url)) return url;
  if (!/^https?:\/\//.test(apiBaseUrl)) return url;
  const origin = apiBaseUrl.replace(/\/api\/?$/, "");
  return url.startsWith("/") ? `${origin}${url}` : `${origin}/${url}`;
};
