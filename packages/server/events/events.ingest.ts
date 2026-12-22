import { Clock, Context, Effect, Result, Layer, Option, Schema } from "effect";
import type { BaseEventJSON } from "@laika/shared/base-event.class";
import {
  CLIENT_EMITTABLE,
  globalEventRegistry,
  MessageActionSelectedEvent,
  MessageCreatedEvent,
  type MessageCreatedData,
} from "@laika/shared/events";
import { isUuidV7 } from "@laika/shared/uuid-v7";
import { EventLogError } from "../runtime/runtime.errors";
import { EventLog } from "./events.log";
import { Events } from "./events.service";
import { EventSchemaRegistry } from "./events.schema.registry";
import { PeerLookup } from "./peers.lookup";
import { SecretInbox, SECRET_MASK } from "../core/secret-inbox.service";

export interface IngestResult {
  readonly accepted: Array<{ id: string; isNew: boolean }>;
  readonly rejected: Array<{ id: string; reason: string; details?: unknown }>;
}

const minimalShape = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  causationId: Schema.optional(Schema.NullOr(Schema.String)),
  timestamp: Schema.optional(Schema.Number),
  data: Schema.optional(Schema.Unknown),
});

const decodeMinimal = Schema.decodeUnknownResult(minimalShape);

/** An invitation without `answerTimeoutMs` waits this long (as the clients). */
const DEFAULT_INVITE_TIMEOUT_MS = 60 * 60_000;

const normalizeBatch = (raw: unknown): unknown[] =>
  Array.isArray(raw) ? raw : [raw];

const tryReadId = (item: unknown): string | null => {
  if (item && typeof item === "object" && item !== null && "id" in item) {
    const id = (item as { id: unknown }).id;
    if (typeof id === "string") return id;
  }
  return null;
};

const makeEventIngest = Effect.gen(function* () {
    const log = yield* EventLog;
    const events = yield* Events;
    const schemas = yield* EventSchemaRegistry;
    const secretInbox = yield* SecretInbox;
    const peers = yield* PeerLookup;

    // A `secret` message (e.g. a pasted OAuth code) must never be persisted in
    // the clear. This is the SINGLE masking chokepoint: deposit the real value
    // in the in-memory SecretInbox (keyed by the event id, consumed once by the
    // skill), then rewrite `data.content` to the mask. Everything downstream —
    // the append-only log, the messages projection, the SSE rebroadcast, and
    // `/api/messages/:id` — derives from this masked event, so the plaintext
    // never leaves this function.
    const maskSecret = (event: BaseEventJSON): Effect.Effect<BaseEventJSON> => {
      const d = event.data as { type?: string; content?: string } | null;
      if (
        event.type !== MessageCreatedEvent.type ||
        !d ||
        d.type !== "secret"
      ) {
        return Effect.succeed(event);
      }
      const real = typeof d.content === "string" ? d.content : "";
      return secretInbox.put(event.id, real).pipe(
        Effect.as({
          ...event,
          data: { ...d, content: SECRET_MASK },
        }),
      );
    };

    const isLateInviteAnswer = (
      type: string,
      data: unknown,
    ): Effect.Effect<boolean, EventLogError> =>
      Effect.gen(function* () {
        if (type !== MessageActionSelectedEvent.type) return false;
        const messageId = (data as { messageId?: unknown } | null)?.messageId;
        if (typeof messageId !== "string") return false;
        const target = yield* log.getById(messageId);
        const invite = target?.data as MessageCreatedData | null | undefined;
        if (!target || !invite?.callInvite) return false;
        // Past its deadline it is missed, whether or not the gate has said so.
        const timeout = invite.answerTimeoutMs;
        const deadline =
          target.timestamp +
          (typeof timeout === "number" && timeout > 0 ? timeout : DEFAULT_INVITE_TIMEOUT_MS);
        if ((yield* Clock.currentTimeMillis) >= deadline) return true;
        return yield* log.hasAnswer(messageId);
      });

    const ingest = (raw: unknown): Effect.Effect<IngestResult, EventLogError> =>
      Effect.gen(function* () {
        const items = normalizeBatch(raw);
        const accepted: IngestResult["accepted"] = [];
        const rejected: IngestResult["rejected"] = [];
        yield* Effect.annotateCurrentSpan({ batchSize: items.length });

        for (const item of items) {
          const minimalResult = decodeMinimal(item);
          if (Result.isFailure(minimalResult)) {
            rejected.push({
              id: tryReadId(item) ?? "<unknown>",
              reason: "schema_invalid",
              details: String(minimalResult.failure),
            });
            continue;
          }
          const minimal = minimalResult.success;

          // Event ids double as the lex-sortable sync cursor; a non-UUIDv7 id
          // sorts after every real event and breaks catch-up/live delivery for
          // every client. Reject them at the door so junk can never enter the
          // append-only log again.
          if (!isUuidV7(minimal.id)) {
            rejected.push({
              id: minimal.id,
              reason: "invalid_id",
              details: { id: minimal.id, expected: "uuidv7" },
            });
            continue;
          }

          // Idempotent by id. A client that sends one message to two
          // servers (it failed over mid-POST, or retried) would otherwise get
          // two replies: once an id is in the log, here or replicated from a
          // peer, a second POST of it is accepted as a no-op and reaches no
          // subscriber. Checked before the secret is deposited, so a repeat
          // cannot overwrite it either.
          if (yield* log.has(minimal.id)) {
            accepted.push({ id: minimal.id, isNew: false });
            continue;
          }

          if (!CLIENT_EMITTABLE.has(minimal.type)) {
            rejected.push({
              id: minimal.id,
              reason: "event_type_not_allowed",
              details: { type: minimal.type },
            });
            continue;
          }

          if (!globalEventRegistry.has(minimal.type)) {
            rejected.push({
              id: minimal.id,
              reason: "unknown_type",
              details: { type: minimal.type },
            });
            continue;
          }

          const dataSchemaOpt = schemas.get(minimal.type);
          if (Option.isSome(dataSchemaOpt)) {
            // The registry is heterogeneous, so it is typed as `Schema.Top`
            // — v4's schema type parameters are invariant, so no single
            // `Codec<…>` can stand for "any event's data schema". The cast is
            // the price of that, and it is safe: everything registered is a
            // decodable codec, and a mismatch surfaces as a decode failure
            // below rather than as a crash.
            const dataResult = Schema.decodeUnknownResult(
              dataSchemaOpt.value as Schema.Codec<unknown>,
            )(minimal.data ?? {});
            if (Result.isFailure(dataResult)) {
              rejected.push({
                id: minimal.id,
                reason: "schema_invalid",
                details: String(dataResult.failure),
              });
              continue;
            }
          }

          // One message, one owner. A client that failed over posts the same
          // id here that it already posted to a peer, which may have stored
          // it without replicating it yet. If the id is old enough to be such
          // a retry, ask the connected peers first: one that has it is the
          // origin, and the event reaches us through replication. Answered
          // like the duplicate above. A fresh message never asks anyone.
          if (yield* peers.ownedElsewhere(minimal.id)) {
            accepted.push({ id: minimal.id, isNew: false });
            continue;
          }

          // An invitation to a call takes its first answer only, while it is
          // open, as the gate and the invitations' fold do. A late one (a
          // notification's button pressed after the card was answered, or
          // after the invitation expired) would still reach every client and
          // change how the card says it ended, and a late "Later" would bring
          // a missed invitation back.
          if (yield* isLateInviteAnswer(minimal.type, minimal.data)) {
            yield* Effect.logInfo(
              `Ingest: ${minimal.id} answers an invitation already answered; ignored`,
            );
            accepted.push({ id: minimal.id, isNew: false });
            continue;
          }

          const rawEvent: BaseEventJSON = {
            id: minimal.id,
            type: minimal.type,
            causationId: minimal.causationId ?? null,
            timestamp: minimal.timestamp ?? Date.now(),
            source: "client",
            data: minimal.data ?? null,
          };
          // Strip any secret out of the payload before it is persisted/published.
          const event = yield* maskSecret(rawEvent);

          const { isNew, seq, origin } = yield* log.append(event);
          if (isNew) yield* events.publish({ ...event, origin, seq });
          accepted.push({ id: event.id, isNew });
        }

        return { accepted, rejected };
      }).pipe(Effect.withSpan("EventIngest.ingest"));

    return { ingest };
  });

export class EventIngest extends Context.Service<
  EventIngest,
  Effect.Success<typeof makeEventIngest>
>()("EventIngest") {
  static readonly Default = Layer.effect(EventIngest)(makeEventIngest);
}