/**
 * The notification categories a prompt's push can carry, and the buttons
 * each one shows. iOS wants a category registered up front with fixed
 * titles, so this table is the one place they are written: the server names
 * a category on a prompt (`MessagePrompt.pushCategory`), the iPhone app
 * registers every category here (its Swift copy is generated from this
 * file), and a tap on a notification's button comes back as that button's
 * `actionId`.
 *
 * A notification's `data` carries, for each button, the prompt's button it
 * answers (see {@link PushButton}): the app posts that button's id and
 * label, so the titles here are only what the lock screen shows.
 *
 * Pure: no I/O, runs on the server and in every client.
 */
import {
  CALL_INVITE_CATEGORY,
  CALL_INVITE_NO_SNOOZE_CATEGORY,
  type MessagePrompt,
} from "./message.prompt";

/** One button of a notification category. */
export interface PushCategoryAction {
  /** The action identifier iOS hands back on a tap. Stable: installed apps know it. */
  readonly actionId: string;
  /** The role of the prompt button it answers (`PromptButton.role`). */
  readonly role: string;
  /** What the lock screen shows. */
  readonly title: string;
  /** A tap opens the app (an answered call starts there); else it answers in the background. */
  readonly foreground: boolean;
  /** Drawn as destructive (red). */
  readonly destructive: boolean;
}

export interface PushCategory {
  readonly id: string;
  readonly actions: ReadonlyArray<PushCategoryAction>;
}

/** A tool call that waits for the user's yes (`kind: "approval"`). */
export const APPROVAL_CATEGORY = "LAIKA_APPROVAL";

const INVITE_ANSWER: PushCategoryAction = {
  actionId: "LAIKA_INVITE_ANSWER",
  role: "answer",
  title: "Answer",
  foreground: true,
  destructive: false,
};
const INVITE_SNOOZE: PushCategoryAction = {
  actionId: "LAIKA_INVITE_SNOOZE",
  role: "snooze",
  title: "Later",
  foreground: false,
  destructive: false,
};
const INVITE_DECLINE: PushCategoryAction = {
  actionId: "LAIKA_INVITE_DECLINE",
  role: "decline",
  title: "Not now",
  foreground: false,
  destructive: false,
};

export const PUSH_CATEGORIES: ReadonlyArray<PushCategory> = [
  { id: CALL_INVITE_CATEGORY, actions: [INVITE_ANSWER, INVITE_SNOOZE, INVITE_DECLINE] },
  { id: CALL_INVITE_NO_SNOOZE_CATEGORY, actions: [INVITE_ANSWER, INVITE_DECLINE] },
  {
    id: APPROVAL_CATEGORY,
    actions: [
      {
        actionId: "LAIKA_APPROVE",
        role: "approve",
        title: "Approve",
        foreground: false,
        destructive: false,
      },
      {
        actionId: "LAIKA_DENY",
        role: "deny",
        title: "Deny",
        foreground: false,
        destructive: true,
      },
    ],
  },
];

export const pushCategoryOf = (id: string | null | undefined): PushCategory | null =>
  PUSH_CATEGORIES.find((c) => c.id === id) ?? null;

/**
 * One button of a notification, as its `data.buttons` carries it: which
 * action of the category it is, and the prompt's button a tap answers.
 */
export interface PushButton {
  readonly actionId: string;
  readonly buttonId: string;
  readonly label: string;
  readonly role: string;
}

/**
 * The buttons of a prompt's notification: each action of its category paired
 * with the prompt's button of that role. Null when the prompt names no
 * category, an unknown one, or lacks a button for one of its actions (the
 * notification then goes plain: a button that answers nothing is worse than
 * none).
 */
export const pushButtonsOf = (prompt: MessagePrompt): ReadonlyArray<PushButton> | null => {
  const category = pushCategoryOf(prompt.pushCategory);
  if (!category) return null;
  const buttons: PushButton[] = [];
  for (const action of category.actions) {
    const button = prompt.buttons.find((b) => b.role === action.role);
    if (!button) return null;
    buttons.push({
      actionId: action.actionId,
      buttonId: button.id,
      label: button.label,
      role: action.role,
    });
  }
  return buttons;
};

/** The button of a notification's `data.buttons` a tapped action names; tolerant of any shape. */
export const pushButtonForAction = (buttons: unknown, actionId: string): PushButton | null => {
  if (!Array.isArray(buttons)) return null;
  for (const b of buttons) {
    if (
      typeof b === "object" &&
      b !== null &&
      (b as PushButton).actionId === actionId &&
      typeof (b as PushButton).buttonId === "string" &&
      typeof (b as PushButton).label === "string"
    ) {
      const { buttonId, label, role } = b as PushButton;
      return { actionId, buttonId, label, role: typeof role === "string" ? role : "" };
    }
  }
  return null;
};
