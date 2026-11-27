import { Context, Effect, Layer } from "effect";
import type * as Scope from "effect/Scope";

/**
 * Which clients are looking at the app right now.
 *
 * ── What counts as "here" ───────────────────────────────────────────────────
 * A client is present while it holds an open `/api/events` SSE stream. That is
 * the whole definition, and it is a good one because the stream is what makes
 * the app live: while it is open the client is receiving every message as it
 * happens, rendered on screen. A notification would be telling someone
 * something they are already looking at.
 *
 * On iOS this lines up with the app's lifecycle, but not for free: the
 * stream is a native socket, and suspending the app freezes it without
 * closing it, so a locked phone stayed "present" for minutes and its pushes
 * (and the Apple Watch's mirrored copies) were skipped. The app therefore
 * closes its streams on entering the background (SSEModule.swift), which ends
 * the scope below at once; coming back sends `APP_FOREGROUNDED` and it
 * reconnects. No heartbeat needed.
 *
 * ── Presence is per client, not per person ──────────────────────────────────
 * Suppression keys on `clientId`, the same id the client registers its push
 * subscription under, so each device decides for itself. A browser tab left
 * open on a laptop mutes only that tab's web push; the phone in your pocket
 * still gets its APNs notification. Making presence global would mean one
 * forgotten tab silencing every device you own.
 *
 * ── Why a count and not a boolean ───────────────────────────────────────────
 * A reconnect overlaps: the client opens the new stream before the old one's
 * scope has finished closing (and `server-events.ts` deliberately closes the
 * old stream only after opening the replacement). A boolean would be cleared
 * by the departing connection and leave a connected client marked absent, so
 * this refcounts instead and only drops to absent when the last stream goes.
 */

/** An id we would never suppress on — guards against a client sending "". */
const isUsable = (clientId: string): boolean => clientId.trim().length > 0;

const makePresence = Effect.gen(function* () {
  const counts = new Map<string, number>();

  /**
   * Mark `clientId` present for the calling scope.
   *
   * Scoped rather than an enter/leave pair on purpose: the SSE handler runs in
   * a per-request scope that Effect closes on disconnect however the stream
   * ended — clean close, network drop, or server shutdown — so there is no
   * path where a client stays wrongly marked present and silently stops
   * receiving notifications forever.
   */
  const track = (clientId: string): Effect.Effect<void, never, Scope.Scope> =>
    !isUsable(clientId)
      ? Effect.void
      : Effect.acquireRelease(
          Effect.sync(() => {
            counts.set(clientId, (counts.get(clientId) ?? 0) + 1);
          }),
          () =>
            Effect.sync(() => {
              const next = (counts.get(clientId) ?? 1) - 1;
              if (next <= 0) counts.delete(clientId);
              else counts.set(clientId, next);
            }),
        ).pipe(Effect.asVoid);

  /** Synchronous: the push fan-out checks this per subscriber, per message. */
  const isPresent = (clientId: string): boolean => counts.has(clientId);

  const present = (): string[] => Array.from(counts.keys());

  const description =
    "Tracks which clients currently hold an open /api/events SSE stream, so " +
    "push notifications can be skipped for a device whose user is already " +
    "looking at the app. Keyed by the same clientId a push subscription uses.";

  return { track, isPresent, present, description };
});

export class Presence extends Context.Service<
  Presence,
  Effect.Success<typeof makePresence>
>()("Presence") {
  static readonly Default = Layer.effect(Presence)(makePresence);
}