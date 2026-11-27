// Push-notification registration for the native iOS shell. The LaikaPush
// NativeModule drives the platform side:
// UNUserNotificationCenter permission prompt → APNs registration → hex device
// token. We then hand the token to the server, which fans assistant messages
// out over APNs (api/core/push.service.ts).

import { Effect, Layer } from 'effect';

export interface PushRegistrationResult {
  granted: boolean;
  deviceToken?: string;
  error?: string;
}

interface NativePushModule {
  registerForPush(callback: (result: PushRegistrationResult) => void): void;
}

declare const NativeModules: { Push?: NativePushModule } | undefined;

function nativePushModule(): NativePushModule | null {
  try {
    if (typeof NativeModules !== 'undefined' && NativeModules?.Push) {
      return NativeModules.Push;
    }
  } catch {
    /* NativeModules not defined in this runtime */
  }
  return null;
}

/**
 * Request permission + APNs token from the native shell and register it with
 * the server. Safe to run on every launch: the system prompt only shows
 * once, and re-POSTing the same token is an idempotent overwrite (iOS tokens
 * can rotate, so re-registering is what Apple recommends anyway). Never
 * fails: a problem is reported in the result's `error`.
 */
export const registerPush = (deps: {
  apiBaseUrl: string;
  getClientId: () => string;
}): Effect.Effect<PushRegistrationResult> =>
  Effect.gen(function* () {
    const module = nativePushModule();
    if (!module) return { granted: false, error: 'unsupported' };

    const result = yield* Effect.callback<PushRegistrationResult>((resume) => {
      module.registerForPush((r) => resume(Effect.succeed(r)));
    });
    if (!result.granted || !result.deviceToken) return result;

    const deviceToken = result.deviceToken;
    const res = yield* Effect.tryPromise({
      try: () =>
        fetch(`${deps.apiBaseUrl}/push/subscribe`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clientId: deps.getClientId(),
            platform: 'apns',
            deviceToken,
          }),
        }),
      catch: (error) => error,
    }).pipe(Effect.result);
    if (res._tag === 'Failure') return { ...result, error: String(res.failure) };
    if (!res.success.ok) return { ...result, error: `subscribe http ${res.success.status}` };
    return result;
  });

/**
 * Push registration as part of the app's services: it runs once when the app
 * actor's Layer is built, in the background, and stops with the actor.
 */
export const pushRegistrationLayer = (deps: {
  apiBaseUrl: string;
  getClientId: () => string;
}): Layer.Layer<never> => Layer.effectDiscard(Effect.forkScoped(registerPush(deps)));
