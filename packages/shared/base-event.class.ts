import { uuidv7 } from "./uuid-v7";

export type EventSource = "client" | "server";

export interface BaseEventOptions {
  id?: string;
  causationId?: string | null;
  timestamp?: number;
  source?: EventSource;
}

/**
 * Wire shape of a BaseEvent — what travels over the network and lives in
 * storage/events.sqlite. This is the canonical record.
 */
export interface BaseEventJSON<D = unknown> {
  id: string;
  type: string;
  causationId: string | null;
  timestamp: number;
  source: EventSource;
  data: D;
  /**
   * The server (node name) that first wrote this event. Set by the server on
   * everything it stores and sends; absent on an event a client is about to
   * POST, and on broadcast-only events that are never stored.
   */
  origin?: string;
  /**
   * The sending server's own arrival order for this event: strictly
   * increasing per server, NOT comparable across servers. A client keeps one
   * `{ node → seq }` cursor per server.
   */
  seq?: number;
}

/**
 * Shared event-log primitive. Five fields plus `data`. UUIDv7 doubles as the
 * sync cursor (lex-sortable). Causation chains via `causationId`; the root has
 * `null`.
 *
 * Not a base class for every in-process event a client emits — XState
 * UPPER_SNAKE_CASE events are a separate vocabulary and never extend this.
 */
export abstract class BaseEvent<D = unknown> {
  static readonly type: string;
  static readonly clientVisible: boolean = true;

  readonly id: string;
  readonly type: string;
  readonly causationId: string | null;
  readonly timestamp: number;
  readonly source: EventSource;
  readonly data: D;

  constructor(data: D, opts: BaseEventOptions = {}) {
    const ctor = this.constructor as typeof BaseEvent;
    if (!ctor.type) {
      throw new Error(
        `${ctor.name} is missing a static \`type\` discriminator`,
      );
    }
    this.type = ctor.type;
    this.id = opts.id ?? uuidv7();
    this.causationId = opts.causationId ?? null;
    this.timestamp = opts.timestamp ?? Date.now();
    this.source = opts.source ?? "client";
    this.data = data;
  }

  toJSON(): BaseEventJSON<D> {
    return {
      id: this.id,
      type: this.type,
      causationId: this.causationId,
      timestamp: this.timestamp,
      source: this.source,
      data: this.data,
    };
  }
}

export type EventClass<D = unknown> = (new (
  data: D,
  opts?: BaseEventOptions,
) => BaseEvent<D>) & {
  readonly type: string;
  readonly clientVisible?: boolean;
};

/**
 * Registry mapping `type` → class so that wire-decoded JSON can be rehydrated
 * into the right BaseEvent subclass. Skills add to this at module load.
 */
export class EventRegistry {
  private readonly map = new Map<string, EventClass<any>>();

  register<D>(cls: EventClass<D>): void {
    if (!cls.type) {
      throw new Error(`Cannot register event class without static type`);
    }
    this.map.set(cls.type, cls);
  }

  registerMany(classes: ReadonlyArray<EventClass<any>>): void {
    for (const cls of classes) this.register(cls);
  }

  get(type: string): EventClass<any> | undefined {
    return this.map.get(type);
  }

  has(type: string): boolean {
    return this.map.has(type);
  }

  types(): string[] {
    return Array.from(this.map.keys());
  }

  /**
   * Rehydrate a wire-shaped event into its BaseEvent subclass instance.
   * Returns `null` if the type is unknown.
   */
  fromJSON(raw: BaseEventJSON): BaseEvent | null {
    const cls = this.map.get(raw.type);
    if (!cls) return null;
    return new cls(raw.data, {
      id: raw.id,
      causationId: raw.causationId,
      timestamp: raw.timestamp,
      source: raw.source,
    });
  }
}

export const globalEventRegistry = new EventRegistry();
