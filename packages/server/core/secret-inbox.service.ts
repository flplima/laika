import { Context, Effect, Layer, Redacted } from "effect";

/**
 * Transient, in-memory store for user-submitted secrets (e.g. an OAuth
 * authorization code pasted into the chat).
 *
 * Why this exists: a "secret" message must reach the skill that needs it (to
 * exchange the code for tokens), yet its plaintext must NEVER be persisted —
 * not in the append-only event log, not in the messages projection, not on the
 * SSE stream, not in client IndexedDB (CWE-532 / OWASP log-hygiene). The
 * masking happens at a single chokepoint (`EventIngest`): the real value is
 * deposited here keyed by the message's event id, then the event's
 * `data.content` is rewritten to `"******"` before it is appended or published.
 * Everything downstream therefore only ever sees the mask.
 *
 * Defense-in-depth against *accidental* leaks (a stray log / `JSON.stringify` /
 * span annotation) while the value sits in the heap: it is wrapped in Effect's
 * {@link Redacted} the moment it enters the inbox and stays wrapped through
 * `consume`. A `Redacted<string>` renders as `<redacted>` when logged or
 * serialized; the consuming skill must call `Redacted.value(...)` to unwrap it
 * at the exact point of use (the token exchange), so the plaintext is never
 * incidentally exposed.
 *
 * The skill recovers the real value out-of-band via `ctx.secret.consume(id)`,
 * which reads-and-deletes it. Values live only in this process's heap for the
 * few seconds between submission and consumption; a restart simply drops them
 * (the user re-pastes). Single-user assistant — a plain Map is sufficient.
 */
const makeSecretInbox = Effect.sync(() => {
    const store = new Map<string, Redacted.Redacted<string>>();

    /**
     * Deposit a secret keyed by the owning message's event id. The plaintext is
     * wrapped in {@link Redacted} on the way in, so nothing downstream (nor the
     * store itself) can leak it via logging/serialization.
     */
    const put = (messageId: string, secret: string): Effect.Effect<void> =>
      Effect.sync(() => {
        store.set(messageId, Redacted.make(secret));
      });

    /**
     * Read-and-delete the secret for a message id (null if absent/consumed).
     * Returns the still-wrapped {@link Redacted} value — callers unwrap with
     * `Redacted.value(...)` only where the plaintext is actually needed.
     */
    const consume = (
      messageId: string,
    ): Effect.Effect<Redacted.Redacted<string> | null> =>
      Effect.sync(() => {
        const v = store.get(messageId);
        if (v !== undefined) store.delete(messageId);
        return v ?? null;
      });

    const description =
      "Transient in-memory store for user-submitted secrets (e.g. pasted " +
      "OAuth codes). Holds the real value (wrapped in Redacted) just long " +
      "enough for a skill to consume it; the value is masked to '******' " +
      "everywhere it would be persisted (event log, messages, SSE, client).";

    return { put, consume, description } as const;
  });

export class SecretInbox extends Context.Service<
  SecretInbox,
  Effect.Success<typeof makeSecretInbox>
>()("SecretInbox") {
  static readonly Default = Layer.effect(SecretInbox)(makeSecretInbox);
}/** The literal stored in place of a masked secret, everywhere it persists. */
export const SECRET_MASK = "******";
