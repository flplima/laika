import { Context, Effect, Layer, Option, Schema } from "effect";
import { CORE_DATA_SCHEMAS } from "./events.schema";

/**
 * Registry of event-type → Schema for `EventIngest` validation. Seeded with
 * the core schemas at construction; skills may add their own via `register`
 * during the load loop.
 */
const makeEventSchemaRegistry = Effect.sync(() => {
      const schemas = new Map<string, Schema.Top>(
        CORE_DATA_SCHEMAS,
      );
      return {
        register: (type: string, schema: Schema.Top): void => {
          schemas.set(type, schema);
        },
        get: (type: string): Option.Option<Schema.Top> =>
          Option.fromNullishOr(schemas.get(type)),
      };
    });

export class EventSchemaRegistry extends Context.Service<
  EventSchemaRegistry,
  Effect.Success<typeof makeEventSchemaRegistry>
>()("EventSchemaRegistry") {
  static readonly Default = Layer.effect(EventSchemaRegistry)(makeEventSchemaRegistry);
}