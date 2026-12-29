/**
 * The types statecharts/conversation-gate.machine.json and ./gate.machine.ts
 * are checked against: the gate's context, the input it is restored from, and
 * the two log events it reacts to.
 */
import type {
  MessageActionSelectedData,
  MessageCreatedData,
} from "@laika/shared/events";
import type { MessagePrompt } from "@laika/shared/message.prompt";
import type { ServerEvent } from "../events/events.service";

/** An assistant message with action buttons, waiting for its answer. */
export interface OpenQuestion {
  readonly id: string;
  /** The buttons' labels, in order (`prompt.buttons`). */
  readonly actions: readonly string[];
  /** Epoch ms after which the server answers it with "no response". */
  readonly deadline: number;
  /**
   * The server that asked it. Only that server answers it with "no
   * response"; the others follow along through replication.
   */
  readonly origin?: string;
  /** What it asks and the rules its answer follows (`promptOf` its message). */
  readonly prompt: MessagePrompt;
  /** The plugin that asked it (`MessageCreatedData.askedBy`), when known. */
  readonly askedBy?: string;
}

/** An assistant message asking for a secret reply (say, an OAuth code). */
export interface OpenSecret {
  readonly id: string;
  readonly skill: string;
  readonly handler: string;
}

export interface Context {
  /** Oldest first; the last one is the question the next reply answers. */
  openQuestions: readonly OpenQuestion[];
  /** Oldest first; the last one is the request the next reply fulfils. */
  openSecrets: readonly OpenSecret[];
}

/** The machine is restored from a context folded from the event log. */
export type Input = Context;

export interface Events {
  MessageCreatedEvent: ServerEvent<MessageCreatedData> & {
    readonly type: "MessageCreatedEvent";
  };
  MessageActionSelectedEvent: ServerEvent<MessageActionSelectedData> & {
    readonly type: "MessageActionSelectedEvent";
  };
}
