import type { MsgCtx, CmdCtx, EvtCtx, SchedCtx } from "../plugins.context";
import type { EventClass } from "@laika/shared/base-event.class";
import type { ModelAlias } from "../../core/language-model.service";

export type MessageHandler = (
  ctx: MsgCtx,
) => Promise<string | void> | string | void;
export type CommandHandler = (
  ctx: CmdCtx,
) => Promise<string | void> | string | void;
export type EventHandler<D = unknown> = (
  ctx: EvtCtx<D>,
) => Promise<string | void> | string | void;
export type ScheduleHandler = (
  ctx: SchedCtx,
) => Promise<string | void> | string | void;

/**
 * A piece of information a handler cannot do its job without, which the user
 * routinely leaves out because the conversation already said it.
 *
 * "make a reminder to wash clothes" right after "how is the weather tomorrow?"
 * is the canonical case: it routes to `todoist.remind` perfectly well on its own
 * words — nothing about the ROUTING is ambiguous — but the date it needs was
 * only ever said in the previous turn. Declaring `needs: ["date"]` is what lets
 * the server go looking for it, and only then.
 *
 * Keep this list short. Every entry costs a model call on the messages that
 * omit it, and a slot nobody actually needs is a tax on every such message.
 */
export type SlotKind = "date";

export interface MessageTrigger {
  readonly kind: "message";
  readonly examples: string[];
  readonly handler: MessageHandler;
  /**
   * Slots this handler needs filled. When the matched message does not supply
   * one, the server resolves it from the conversation and hands the result to
   * the handler as `ctx.resolved`. See packages/core/skills/resolve-references.
   */
  readonly needs?: readonly SlotKind[];
  /**
   * The model alias `ctx.agent.run` and `ctx.ai.generateText` use in this
   * handler when the call names no `model`. Unset: the default model.
   */
  readonly model?: ModelAlias;
}

export interface CommandTrigger {
  readonly kind: "command";
  readonly command: string;
  readonly handler: CommandHandler;
  /**
   * Match only with the leading slash. Commands otherwise also match their
   * bare first word, which is wrong for a verb that is an ordinary word.
   */
  readonly slashOnly?: boolean;
}

export interface EventTrigger<D = unknown> {
  readonly kind: "event";
  readonly cls: EventClass<D>;
  readonly handler: EventHandler<D>;
}

export interface ScheduleTrigger {
  readonly kind: "schedule";
  /** Cron expression in `min hour day-of-month month day-of-week` format. */
  readonly cron: string;
  /** IANA timezone the cron fires in (defaults to `process.env.TZ` / UTC). */
  readonly timezone?: string;
  /**
   * When true, the fire does NOT emit a `CronFiredEvent` (the handler runs with
   * a null causation root). Use for high-frequency polling schedules (e.g. a
   * once-a-minute tick) that would otherwise flood the append-only log.
   */
  readonly silent?: boolean;
  /** What the schedule does, in a few words, for the app's Cron page. */
  readonly description?: string;
  /** The handler's default model alias, as on {@link MessageTrigger}. */
  readonly model?: ModelAlias;
  readonly handler: ScheduleHandler;
}

export type Trigger =
  MessageTrigger | CommandTrigger | EventTrigger<any> | ScheduleTrigger;

/**
 * Trigger on a user message that the classifier matched to this handler.
 * Pass example phrases so the classifier can learn the intent.
 */
export const onMessage = (
  examples: string[],
  handler: MessageHandler,
  options?: { needs?: readonly SlotKind[]; model?: ModelAlias },
): MessageTrigger => ({
  kind: "message",
  examples,
  handler,
  ...(options?.needs ? { needs: options.needs } : {}),
  ...(options?.model ? { model: options.model } : {}),
});

/**
 * Trigger on a slash-style command (first word match). Bypasses the
 * classifier entirely.
 */
export const onCommand = (
  command: string,
  handler: CommandHandler,
  options?: { slashOnly?: boolean },
): CommandTrigger => ({
  kind: "command",
  command: command.startsWith("/") ? command.slice(1) : command,
  handler,
  ...(options?.slashOnly ? { slashOnly: true } : {}),
});

/**
 * Trigger on any BaseEvent class. Useful for cross-skill observation and for
 * skill-defined domain events.
 */
export const onEvent = <D>(
  cls: EventClass<D>,
  handler: EventHandler<D>,
): EventTrigger<D> => ({
  kind: "event",
  cls,
  handler,
});

/**
 * Trigger on a cron schedule. Emits CronFiredEvent then runs the handler.
 */
export const onSchedule = (
  spec: {
    cron: string;
    timezone?: string;
    silent?: boolean;
    description?: string;
    model?: ModelAlias;
  },
  handler: ScheduleHandler,
): ScheduleTrigger => ({
  kind: "schedule",
  cron: spec.cron,
  timezone: spec.timezone,
  silent: spec.silent,
  description: spec.description,
  ...(spec.model ? { model: spec.model } : {}),
  handler,
});
