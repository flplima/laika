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
  type AiStreamingEvent,
  type AiThinkingEvent,
  type MessageActionSelectedLocalEvent,
  type MessageReceivedFromServerEvent,
  type ServerConnectionEstablishedEvent,
  type ServerConnectionLostEvent,
  type ServerInitializedClientEvent,
  type ServerReplayStartedEvent,
  type ThreadEventReceivedEvent,
  ApprovalsChangedEvent,
} from "../local-events";
import {
  postLocalEvent,
  ServerEventsConnection,
  type ConnectionMemory,
  type ServerEventsDeps,
} from "../server-events";
import {
  APPROVALS_HISTORY_LIMIT,
  approvalAtOf,
  approvalOutcomeOf,
  clippedArgRowsOf,
  type ApprovalLogRowWire,
  type ApprovalRuleWire,
} from "@laika/shared/approvals";
import {
  SidebarPanelSchema,
  type ApprovalHistoryRowValue,
  type ApprovalRuleValue,
  type ApprovalsValue,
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
  | Plain<AiStreamingEvent>
  | Plain<ThreadEventReceivedEvent>
  | Plain<ApprovalsChangedEvent>;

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
    /**
     * The Approvals screen's rules and history (`GET <base>/actions/rules`
     * and `GET <base>/actions`). Never fails: anything that goes wrong
     * (an older server's 404 included) is null.
     */
    readonly fetchApprovals: () => Effect.Effect<ApprovalsValue | null>;
    /** `DELETE <base>/actions/rules/:ruleId`. Never fails: true when it went. */
    readonly removeApprovalRule: (ruleId: string) => Effect.Effect<boolean>;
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

        fetchApprovals: () => Effect.promise(() => fetchApprovals(live.apiBaseUrl)),

        removeApprovalRule: (ruleId) =>
          Effect.promise(() => removeApprovalRule(live.apiBaseUrl, ruleId)),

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

/** A rule as the screen keeps it; null for a malformed one. */
const approvalRuleOf = (raw: unknown): ApprovalRuleValue | null => {
  const r = raw as Partial<ApprovalRuleWire> | null;
  if (!r || typeof r.ruleId !== "string" || typeof r.toolId !== "string") return null;
  return {
    ruleId: r.ruleId,
    toolId: r.toolId,
    title: typeof r.title === "string" ? r.title : r.toolId,
    owner: typeof r.owner === "string" ? r.owner : "",
    setAt: typeof r.setAt === "number" ? r.setAt : 0,
  };
};

/** A log row as the screen keeps it: args clipped as the card shows them; null for a malformed one. */
const approvalHistoryRowOf = (raw: unknown): ApprovalHistoryRowValue | null => {
  const r = raw as Partial<ApprovalLogRowWire> | null;
  if (!r || typeof r.id !== "string" || typeof r.status !== "string") return null;
  const row = { ...r, requestedAt: typeof r.requestedAt === "number" ? r.requestedAt : 0 } as ApprovalLogRowWire;
  return {
    id: row.id,
    title: typeof row.title === "string" ? row.title : "a tool",
    owner: typeof row.owner === "string" ? row.owner : "",
    outcome: approvalOutcomeOf(row),
    at: approvalAtOf(row),
    args: clippedArgRowsOf(row.shownArgs),
    ...(typeof row.messageId === "string" ? { messageId: row.messageId } : {}),
  };
};

/** The rules and the last {@link APPROVALS_HISTORY_LIMIT} calls; null when either fails. */
export const fetchApprovals = async (apiBaseUrl: string): Promise<ApprovalsValue | null> => {
  try {
    const [rulesRes, logRes] = await Promise.all([
      fetch(`${apiBaseUrl}/actions/rules`),
      fetch(`${apiBaseUrl}/actions?limit=${APPROVALS_HISTORY_LIMIT}`),
    ]);
    if (!rulesRes.ok || !logRes.ok) return null;
    return approvalsOf(await rulesRes.json(), await logRes.json());
  } catch {
    return null;
  }
};

/** The two answers as the screen keeps them, dropping rows that do not parse. */
export const approvalsOf = (rulesBody: unknown, logBody: unknown): ApprovalsValue => {
  const rules = (rulesBody as { rules?: unknown } | null)?.rules;
  const actions = (logBody as { actions?: unknown } | null)?.actions;
  return {
    rules: (Array.isArray(rules) ? rules : [])
      .map(approvalRuleOf)
      .filter((r): r is ApprovalRuleValue => r !== null),
    history: (Array.isArray(actions) ? actions : [])
      .slice(0, APPROVALS_HISTORY_LIMIT)
      .map(approvalHistoryRowOf)
      .filter((r): r is ApprovalHistoryRowValue => r !== null),
  };
};

export const removeApprovalRule = async (apiBaseUrl: string, ruleId: string): Promise<boolean> => {
  try {
    const res = await fetch(`${apiBaseUrl}/actions/rules/${encodeURIComponent(ruleId)}`, {
      method: "DELETE",
    });
    return res.ok;
  } catch {
    return false;
  }
};
