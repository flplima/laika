/**
 * What a call needs from the server besides its socket: which server the app
 * is on now, and the kinds of call its plugins registered
 * (`GET <api base>/call/modes`).
 */

import { Context, Effect, Layer } from "effect";
import type { CallModeView } from "@laika/shared/call";

const isMode = (value: unknown): value is CallModeView => {
  const m = value as Partial<CallModeView> | null;
  return (
    typeof m === "object" &&
    m !== null &&
    typeof m.id === "string" &&
    typeof m.title === "string" &&
    typeof m.durationSec === "number" &&
    typeof m.maxExtendSec === "number"
  );
};

export class CallServer extends Context.Service<
  CallServer,
  {
    /** The API base the app uses now (the server directory's choice). */
    readonly apiBaseUrl: () => string;
    /**
     * The modes that server offers. Empty when it has none, cannot be reached
     * or is too old to know the route: then there is no call to offer.
     */
    readonly modes: Effect.Effect<ReadonlyArray<CallModeView>>;
  }
>()("@laika/client/CallServer") {
  static layer(apiBaseUrl: () => string): Layer.Layer<CallServer> {
    return Layer.succeed(CallServer, {
      apiBaseUrl,
      modes: Effect.tryPromise(async (signal) => {
        const res = await fetch(`${apiBaseUrl()}/call/modes`, { signal });
        if (!res.ok) return [];
        const body = (await res.json()) as { readonly modes?: unknown } | null;
        return Array.isArray(body?.modes) ? body.modes.filter(isMode) : [];
      }).pipe(Effect.orElseSucceed((): ReadonlyArray<CallModeView> => [])),
    });
  }
}
