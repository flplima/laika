// The buttons on a prompt's notification (iPhone). The server sends a
// prompt's push with an APNs category (`PUSH_CATEGORIES`,
// `@laika/shared/push.categories`, which Swift registers from the generated
// `NotificationCategories.swift`) and, in `data`, the message id, the node
// that sent it and its buttons (`data.buttons`: each action of the category
// paired with the prompt's button it answers). Swift hands each button press
// here (`AppDelegate.swift`):
//
// - A `foreground` action (Answer on an invitation) opens the app. Once the
//   prompt is in the chat, it is answered as a tap on the card answers it
//   (for an invitation: the answer goes to the server and the call starts,
//   `linkCallInvites`). Already answered, or missed: nothing happens, and the
//   app shows the chat.
// - Any other action (Later, Not now, Approve, Deny) does not open the app.
//   It posts the answer to the server the prompt came from, as a
//   `MessageActionSelectedEvent` that names the message and the button
//   (`buttonId`, the id of the prompt's button), as the card's buttons do. A
//   late button press must never become a message Laika replies to. The
//   server keeps the first answer only. If the post fails, Swift says so
//   with a local notification and the prompt is still open in the chat.
//
// An invitation from an old server carries no `data.buttons`, only its
// labels by role (`data.callInvite`); its buttons' ids are their roles.
//
// The app may be running (Swift calls `__laikaNotificationAction`) or not
// (a foreground action: it waits in Swift until the app has mounted and takes
// it, `__laikaTakeNotificationAction`; the others: Swift evaluates this
// bundle headless and asks `__laikaNotificationRequest` for the request to
// send). Everything that decides is here, pure where it can be.

import { MessageActionSelectedEvent } from '@laika/shared/events';
import { uuidv7 } from '@laika/shared/uuid-v7';
import {
  CALL_INVITE_CATEGORY,
  CALL_INVITE_NO_SNOOZE_CATEGORY,
} from '@laika/shared/message.prompt';
import {
  PUSH_CATEGORIES,
  pushButtonForAction,
  pushCategoryOf,
  type PushCategoryAction,
} from '@laika/shared/push.categories';
import { messagePromptOf } from '@laika/client/client-core/message-prompt';
import { Message, type Model } from '@laika/client/view/chat.model';
import type { IosNativeRuntimeHandle } from '@laika/client/view/chat.ios-runtime';

/** The invitation categories the server sends and Swift registers. */
export { CALL_INVITE_CATEGORY, CALL_INVITE_NO_SNOOZE_CATEGORY };

const inviteActionId = (role: string): string => {
  const action = pushCategoryOf(CALL_INVITE_CATEGORY)?.actions.find((a) => a.role === role);
  if (!action) throw new Error(`no ${role} action on ${CALL_INVITE_CATEGORY}`);
  return action.actionId;
};

/** An invitation's buttons' identifiers (`UNNotificationAction`), from the table. */
export const NOTIFICATION_ACTIONS = {
  answer: inviteActionId('answer'),
  snooze: inviteActionId('snooze'),
  decline: inviteActionId('decline'),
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

/** A button pressed on any prompt's notification. */
export interface PromptNotificationAction {
  /** The tapped action (`PushCategoryAction.actionId`). */
  readonly actionId: string;
  /** The role of the prompt's button it answers. */
  readonly role: string;
  /** It opened the app: answered in the chat, as a tap on the card. */
  readonly foreground: boolean;
  /** The prompt's message. */
  readonly messageId: string;
  /** The prompt's button it answers: what is posted. */
  readonly buttonId: string;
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

const parseInfo = (userInfo: unknown): Record<string, unknown> | null => {
  let info: unknown = userInfo;
  if (typeof info === 'string') {
    try {
      info = JSON.parse(info);
    } catch {
      return null;
    }
  }
  return asRecord(info);
};

/** The action of the table a tapped identifier is: in its category first, else any. */
const tableActionFor = (
  category: unknown,
  actionId: string,
): PushCategoryAction | null => {
  const own = pushCategoryOf(typeof category === 'string' ? category : null);
  const found = own?.actions.find((a) => a.actionId === actionId);
  if (found) return found;
  for (const c of PUSH_CATEGORIES) {
    const a = c.actions.find((x) => x.actionId === actionId);
    if (a) return a;
  }
  return null;
};

/**
 * The action a button press is, from the notification's `userInfo` (the APNs
 * payload, as JSON or an object) and the button's identifier. Null for
 * anything else: the notification's body, an identifier the table does not
 * have, a payload without the prompt's button for it (and, for an
 * invitation, without its label: Later with no snooze left).
 */
export const promptActionFrom = (
  userInfo: unknown,
  actionId: string,
): PromptNotificationAction | null => {
  const info = parseInfo(userInfo);
  const data = asRecord(info?.data);
  const messageId = nonEmpty(data?.messageId);
  if (!data || !messageId) return null;
  const action = tableActionFor(asRecord(info?.aps)?.category, actionId);
  if (!action) return null;
  const node = nonEmpty(data.node);
  const button = pushButtonForAction(data.buttons, actionId);
  if (button && nonEmpty(button.label) && nonEmpty(button.buttonId)) {
    return {
      actionId,
      role: action.role,
      foreground: action.foreground,
      messageId,
      buttonId: button.buttonId,
      option: button.label,
      node,
    };
  }
  // An old server's invitation: its labels by role, the roles as ids.
  const invite = asRecord(data.callInvite);
  const option = invite ? nonEmpty(invite[action.role]) : null;
  if (!option) return null;
  return {
    actionId,
    role: action.role,
    foreground: action.foreground,
    messageId,
    buttonId: action.role,
    option,
    node,
  };
};

/**
 * An invitation's button press, in the shape the invitation's code reads:
 * null for anything that is not one of its three buttons.
 */
export const inviteActionFrom = (
  userInfo: unknown,
  actionId: string,
): InviteNotificationAction | null => {
  const kind = (Object.keys(NOTIFICATION_ACTIONS) as InviteActionKind[]).find(
    (k) => NOTIFICATION_ACTIONS[k] === actionId,
  );
  if (!kind) return null;
  const data = asRecord(parseInfo(userInfo)?.data);
  if (!asRecord(data?.callInvite) && !Array.isArray(data?.buttons)) return null;
  const action = promptActionFrom(userInfo, actionId);
  if (!action) return null;
  return { kind, messageId: action.messageId, option: action.option, node: action.node };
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
  action: InviteNotificationAction | PromptNotificationAction,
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
      buttonId: 'buttonId' in action ? action.buttonId : action.kind,
    },
  }),
});

/**
 * Headless (the app is not running): the request for a background action
 * (Later, Not now, Approve, Deny), as JSON, or null when there is nothing to
 * send. A foreground action (Answer) is never sent from here: it opens the
 * app.
 */
export const notificationRequestJson = (
  userInfo: unknown,
  actionId: string,
  ctx: ServerContext,
): string | null => {
  const action = promptActionFrom(userInfo, actionId);
  if (!action || action.foreground) return null;
  return JSON.stringify(answerRequest(action, ctx));
};

/** How long a foreground action waits for its prompt to reach the chat. */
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
 * A button pressed while the app runs (or once it has mounted after a
 * foreground action opened it).
 */
export const handleNotificationAction = async (
  deps: NotificationActionDeps,
  userInfo: unknown,
  actionId: string,
): Promise<NotificationActionOutcome> => {
  const action = promptActionFrom(userInfo, actionId);
  if (!action) return 'ignored';
  if (!action.foreground) {
    try {
      return (await deps.send(answerRequest(action, deps.servers())))
        ? 'posted'
        : 'post-failed';
    } catch {
      return 'post-failed';
    }
  }
  // Opened the app: as a tap on the card, once the prompt is in the chat (on
  // a cold start it comes with the catch-up).
  const deadline = Date.now() + (deps.waitMs ?? ANSWER_WAIT_MS);
  for (;;) {
    const message = deps.app
      .getModel()
      .messages.find((m) => m.id === action.messageId);
    const state = message ? messagePromptOf(message) : null;
    const buttons = state?.prompt.buttons ?? [];
    const button =
      buttons.find((b) => b.id === action.buttonId) ??
      buttons.find((b) => b.role === action.role);
    if (message && state && button) {
      // Missed by now, even if the chat has not marked it yet.
      if (state.answered || (state.deadline !== null && Date.now() >= state.deadline)) {
        return 'not-open';
      }
      deps.app.dispatchMessage(
        Message.TappedQuestionOption({
          messageId: action.messageId,
          option: button.label,
        }),
      );
      return 'answered';
    }
    if (Date.now() >= deadline) return 'not-found';
    await sleep(ANSWER_POLL_MS);
  }
};

/** How many of the newest messages are looked at for answered prompts. */
const ANSWERED_WINDOW = 200;

/**
 * The prompts among the newest messages that have an answer: their
 * notifications, if still on the lock screen, are stale (`withdrawAnswered`).
 */
export const answeredPromptIds = (model: Pick<Model, 'messages'>): ReadonlyArray<string> => {
  const ids: string[] = [];
  for (const m of model.messages.slice(-ANSWERED_WINDOW)) {
    if (messagePromptOf(m)?.answered) ids.push(m.id);
  }
  return ids;
};

/**
 * Tracks the answered prompts and hands each newly answered one to `withdraw`
 * once (Swift removes its delivered notification). The first call hands over
 * every answered prompt the app has, so a notification answered elsewhere
 * while the app was closed goes when it opens and catches up.
 */
export const withdrawAnswered = (
  withdraw: (messageIds: ReadonlyArray<string>) => void,
): ((model: Pick<Model, 'messages'>) => void) => {
  const done = new Set<string>();
  return (model) => {
    const fresh = answeredPromptIds(model).filter((id) => !done.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) done.add(id);
    withdraw(fresh);
  };
};
