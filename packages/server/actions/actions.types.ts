/**
 * The types ./actions.machine.ts is checked against: one parked tool call's
 * record (its context, and the input it is restored from), and the log
 * events that move it.
 */
import type {
  ActionDecidedData,
  ActionFinishedData,
  ActionRefData,
  ActionRequestedData,
} from "@laika/shared/events";
import type { ServerEvent } from "../events/events.service";

export type ActionStatus =
  | "requested"
  | "approved"
  | "started"
  | "finished"
  | "rejected"
  | "expired"
  | "unknown";

/** One parked call and how far it got. */
export interface ActionRecord extends ActionRequestedData {
  /** The ActionRequestedEvent's id. */
  readonly id: string;
  /** Epoch ms of the request. */
  readonly requestedAt: number;
  /** What caused the request (the turn, the thread step, the handler's event). */
  readonly causationId: string | null;
  readonly status: ActionStatus;
  /** The card message asking the user, once it is in the log. */
  readonly messageId?: string;
  readonly decision?: {
    readonly decision: "approve" | "reject";
    readonly buttonId: string;
    readonly selectionId: string;
    readonly at: number;
  };
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly outcome?: ActionFinishedData["outcome"];
  readonly result?: string;
  readonly error?: string;
}

export interface Context {
  action: ActionRecord;
}

/** The machine is restored from a record folded from the event log. */
export type Input = ActionRecord;

export interface Events {
  ActionDecidedEvent: ServerEvent<ActionDecidedData> & {
    readonly type: "ActionDecidedEvent";
  };
  ActionStartedEvent: ServerEvent<ActionRefData> & {
    readonly type: "ActionStartedEvent";
  };
  ActionFinishedEvent: ServerEvent<ActionFinishedData> & {
    readonly type: "ActionFinishedEvent";
  };
  ActionExpiredEvent: ServerEvent<ActionRefData> & {
    readonly type: "ActionExpiredEvent";
  };
}
