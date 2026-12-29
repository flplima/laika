// The buttons on an invitation's notification (iPhone): Answer, Later and
// Not now. The server sends the invitation's push with an APNs category and,
// in `data`, the message id, its three labels and the node that sent it
// (`pushPayloadFor`, server `plugins/push-subscriber.ts`). Swift registers the
// categories and hands each button press here (`AppDelegate.swift`):
//
// - **Answer** opens the app. Once the invitation is in the chat, it is
//   answered as a tap on the card answers it: the answer goes to the server
//   and the call starts (`linkCallInvites`). Already answered, or missed:
//   nothing happens, and the app shows the chat.
// - **Later** and **Not now** do not open the app. They post the answer to
//   the server the invitation came from, as a `MessageActionSelectedEvent`
//   that names the invitation and the button (`buttonId`: `snooze` or
//   `decline`, the ids of its prompt's buttons, `@laika/shared/message.prompt`),
//   as the card's buttons do. A late button press must never become a
//   message Laika replies to. The server keeps the first answer only. If the
//   post fails, the invitation is still open in the chat.
//
// The app may be running (Swift calls `__laikaNotificationAction`) or not
// (Answer: the action waits in Swift until the app has mounted and takes it,
// `__laikaTakeNotificationAction`; Later and Not now: Swift evaluates this
// bundle headless and asks `__laikaNotificationRequest` for the request to
// send). Everything that decides is here, pure where it can be.

import { MessageActionSelectedEvent } from '@laika/shared/events';
import { uuidv7 } from '@laika/shared/uuid-v7';
import { messagePromptOf } from '@laika/client/client-core/message-prompt';
import { Message } from '@laika/client/view/chat.model';
import type { IosNativeRuntimeHandle } from '@laika/client/view/chat.ios-runtime';

/** The categories the server sends and Swift registers. */
export {
  CALL_INVITE_CATEGORY,
  CALL_INVITE_NO_SNOOZE_CATEGORY,
} from '@laika/shared/message.prompt';

/** The buttons' identifiers (`UNNotificationAction`). */
export const NOTIFICATION_ACTIONS = {
  answer: 'LAIKA_INVITE_ANSWER',
  snooze: 'LAIKA_INVITE_SNOOZE',
  decline: 'LAIKA_INVITE_DECLINE',
} as const;

export type InviteActionKind = keyof typeof NOTIFICATION_ACTIONS;

/** A button pressed on an invitation's notification. */
export interface InviteNotificationAction {
  /** The button, also its id and its role in the invitation's prompt. */
  readonly kind: InviteActionKind;
  /** The invitation's message. */
  readonly messageId: string;
  /** The label the invitation has for this button: what is posted. */
  readonly option: string;
  /** The server that sent it, if the push said. */
  readonly node: string | null;
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const nonEmpty = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value : null;

/**
 * The action a button press is, from the notification's `userInfo` (the APNs
 * payload, as JSON or an object) and the button's identifier. Null for
 * anything else: the notification's body, another kind of notification, a
 * payload without the invitation's labels, or a button it has no label for
 * (Later with no snooze left).
 */
export const inviteActionFrom = (
  userInfo: unknown,
  actionId: string,
): InviteNotificationAction | null => {
  let info: unknown = userInfo;
  if (typeof info === 'string') {
    try {
      info = JSON.parse(info);
    } catch {
      return null;
    }
  }
  const data = asRecord(asRecord(info)?.data);
  const invite = asRecord(data?.callInvite);
  const messageId = nonEmpty(data?.messageId);
  if (!data || !invite || !messageId) return null;
  const kind = (Object.keys(NOTIFICATION_ACTIONS) as InviteActionKind[]).find(
    (k) => NOTIFICATION_ACTIONS[k] === actionId,
  );
  if (!kind) return null;
  const option = nonEmpty(invite[kind]);
  if (!option) return null;
  return { kind, messageId, option, node: nonEmpty(data.node) };
};

/** What the app knows about its servers, to pick the one to answer. */
export interface ServerContext {
  /** The server in use now (`<origin>/api`). */
  readonly current: string;
  /** Every server the app knows: the build-time list and the discovered. */
  readonly servers: ReadonlyArray<string>;
  /** Each node's server, as the app has seen them answer. */
  readonly nodeBases: Readonly<Record<string, string>>;
}

const trimSlash = (s: string): string => s.replace(/\/+$/, '');

/**
 * Where to post the answer: the server the invitation came from when the app
 * knows it (and it is one of the app's own: a push never sends the app
 * somewhere new), else the server in use.
 */
export const answerServer = (
  node: string | null,
  ctx: ServerContext,
): string => {
  const known = new Set([ctx.current, ...ctx.servers].map(trimSlash));
  const fromNode = node ? ctx.nodeBases[node] : undefined;
  if (fromNode && known.has(trimSlash(fromNode))) return trimSlash(fromNode);
  return trimSlash(ctx.current);
};

/** The POST that answers the invitation without opening the app. */
export interface AnswerRequest {
  readonly url: string;
  readonly body: string;
}

export const answerRequest = (
  action: InviteNotificationAction,
  ctx: ServerContext,
  wire: { readonly id: string; readonly now: number } = {
    id: uuidv7(),
    now: Date.now(),
  },
): AnswerRequest => ({
  url: `${answerServer(action.node, ctx)}/events`,
  body: JSON.stringify({
    id: wire.id,
    type: MessageActionSelectedEvent.type,
    causationId: action.messageId,
    timestamp: wire.now,
    source: 'client',
    data: {
      messageId: action.messageId,
      selected: action.option,
      buttonId: action.kind,
    },
  }),
});

/**
 * Headless (the app is not running): the request for a Later or Not now, as
 * JSON, or null when there is nothing to send. Answer is never sent from
 * here: it opens the app.
 */
export const notificationRequestJson = (
  userInfo: unknown,
  actionId: string,
  ctx: ServerContext,
): string | null => {
  const action = inviteActionFrom(userInfo, actionId);
  if (!action || action.kind === 'answer') return null;
  return JSON.stringify(answerRequest(action, ctx));
};

/** How long Answer waits for its invitation to reach the chat. */
export const ANSWER_WAIT_MS = 20_000;
const ANSWER_POLL_MS = 100;

export interface NotificationActionDeps {
  readonly app: Pick<IosNativeRuntimeHandle, 'getModel' | 'dispatchMessage'>;
  readonly servers: () => ServerContext;
  /** Sends the request; resolves true when the server took it. */
  readonly send: (request: AnswerRequest) => Promise<boolean>;
  readonly waitMs?: number;
}

/** What became of a button press. */
export type NotificationActionOutcome =
  | 'answered'
  | 'posted'
  | 'post-failed'
  | 'not-open'
  | 'not-found'
  | 'ignored';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A button pressed while the app runs (or once it has mounted after Answer
 * opened it).
 */
export const handleNotificationAction = async (
  deps: NotificationActionDeps,
  userInfo: unknown,
  actionId: string,
): Promise<NotificationActionOutcome> => {
  const action = inviteActionFrom(userInfo, actionId);
  if (!action) return 'ignored';
  if (action.kind !== 'answer') {
    try {
      return (await deps.send(answerRequest(action, deps.servers())))
        ? 'posted'
        : 'post-failed';
    } catch {
      return 'post-failed';
    }
  }
  // Answer: as a tap on the card, once the invitation is in the chat (on a
  // cold start it comes with the catch-up).
  const deadline = Date.now() + (deps.waitMs ?? ANSWER_WAIT_MS);
  for (;;) {
    const message = deps.app
      .getModel()
      .messages.find((m) => m.id === action.messageId);
    const state = message ? messagePromptOf(message) : null;
    const answer = state?.prompt.buttons.find((b) => b.role === 'answer');
    if (message && state && answer) {
      // Missed by now, even if the chat has not marked it yet.
      if (state.answered || (state.deadline !== null && Date.now() >= state.deadline)) {
        return 'not-open';
      }
      deps.app.dispatchMessage(
        Message.TappedQuestionOption({
          messageId: action.messageId,
          option: answer.label,
        }),
      );
      return 'answered';
    }
    if (Date.now() >= deadline) return 'not-found';
    await sleep(ANSWER_POLL_MS);
  }
};
