/**
 * iOS Native Mobile App Entry (`packages/client-mobile/src/mobile.app.ts`)
 *
 * Starts the XState app actor on this platform's Layers and renders it with
 * The iOS app (`mountIosApp` -> `startIosNativeRuntime`): `IosNativeNode`
 * trees from `@laika/client/view/chat.ios-binding.ts`, streamed as JSON
 * to SwiftUI (`NativeViewBridge.swift`).
 */

import { Layer } from 'effect';
import {
  SCENARIOS_BY_ID,
  scenarioId as makeScenarioId,
  scenarioTimestamp,
} from '@laika/client/client-core/scenarios';
import {
  startIosNativeRuntime,
  type IosNativeRuntimeHandle,
} from '@laika/client/view/chat.ios-runtime';
import { InMemoryKv } from './platform/ios.kv.js';
import { pushRegistrationLayer } from './platform/ios.push.js';
import {
  handleNotificationAction,
  type NotificationActionOutcome,
  type ServerContext,
} from './platform/ios.notification-actions.js';
import {
  createMobileAppLayer,
  createMobileCallLayer,
  getApiBaseUrl,
  initPlatform,
  serverBasesOf,
  setPlatformOptionsForTesting,
  type PlatformOptions,
} from './state/mobile-chat.platform.js';

export async function mountIosApp(
  options?: PlatformOptions,
): Promise<IosNativeRuntimeHandle> {
  const nativeKvGet = (
    globalThis as { __laikaKvGet?: (key: string) => string | null }
  ).__laikaKvGet;
  let scenarioActive = false;
  if (!options && typeof nativeKvGet === 'function') {
    const scenarioKey = nativeKvGet('laika.scenario');
    const scenario = scenarioKey ? SCENARIOS_BY_ID[scenarioKey] : undefined;
    if (scenario) {
      delete (globalThis as { __LAIKA_API_BASE__?: string }).__LAIKA_API_BASE__;
      delete (globalThis as { __LAIKA_API_BASES__?: unknown }).__LAIKA_API_BASES__;
      const kv = new InMemoryKv();
      const seed = scenario.seed ?? [];
      for (let i = 0; i < seed.length; i++) {
        const m = seed[i]!;
        const id = makeScenarioId(i + 1);
        await kv.setItem(
          `msg:${id}`,
          JSON.stringify({
            id,
            type: m.type ?? 'text',
            content: m.content,
            role: m.role,
            createdAt: new Date(scenarioTimestamp(i + 1)).toISOString(),
            ...(m.metadata ? { metadata: JSON.stringify(m.metadata) } : {}),
          }),
        );
      }
      setPlatformOptionsForTesting({
        kv,
        apiBaseUrl: 'https://scenario.laika.test/api',
        openStream: (_url, h) => {
          setTimeout(() => {
            h.onOpen();
            h.onEvent('replay', JSON.stringify({ total: 0 }));
            h.onEvent('live', JSON.stringify({ at: scenarioTimestamp(9999) }));
            // Live traffic after the marker, as the test harness plays it.
            const pushes =
              typeof scenario.push === 'function' ? scenario.push() : (scenario.push ?? []);
            for (const event of pushes) h.onEvent('event', JSON.stringify(event));
          }, 0);
          return { close: () => {} };
        },
      });
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
        const url = String(
          typeof input === 'string'
            ? input
            : (input as { url?: string })?.url,
        );
        const doc = Object.entries(scenario.documents ?? {}).find(([suffix]) =>
          url.includes(suffix),
        );
        if (doc) {
          return {
            ok: true,
            status: 200,
            text: () => Promise.resolve(doc[1]),
            json: () => Promise.resolve({}),
          } as unknown as Response;
        }
        return realFetch(input as RequestInfo, init);
      }) as typeof fetch;
      scenarioActive = true;
    }
  }

  const apiBase = scenarioActive
    ? 'https://scenario.laika.test/api'
    : (globalThis as { __LAIKA_API_BASE__?: string }).__LAIKA_API_BASE__ ||
      options?.apiBaseUrl ||
      getApiBaseUrl();

  if (!scenarioActive) {
    (globalThis as { __LAIKA_API_BASE__?: string }).__LAIKA_API_BASE__ = apiBase;
  }

  const platform = await initPlatform(
    scenarioActive ? undefined : { apiBaseUrl: apiBase, ...options },
  );
  const layer = Layer.merge(
    createMobileAppLayer(platform),
    pushRegistrationLayer(platform.serverEventsDeps),
  );
  const handle = await startIosNativeRuntime({
    layer,
    callLayer: createMobileCallLayer(platform),
    serverBases: serverBasesOf(platform),
  });
  installNotificationActions(handle, platform.serverContext);
  if (scenarioActive && typeof nativeKvGet === 'function') {
    const autoTapLabel = nativeKvGet('laika.autoTap');
    if (autoTapLabel) {
      setTimeout(() => {
        handle.tapByLabel(autoTapLabel);
      }, 250);
    }
  }
  return handle;
}

type Globals = {
  __laikaNotificationAction?: (
    userInfo: string,
    actionId: string,
    done?: (outcome: NotificationActionOutcome) => void,
  ) => void;
  __laikaTakeNotificationAction?: () => string | null;
};

/**
 * A button pressed on an invitation's notification, handed over by Swift:
 * at once while the app runs (`__laikaNotificationAction`), or, for Answer
 * on a cold start, taken here once the app has mounted
 * (`__laikaTakeNotificationAction`). See `ios.notification-actions.ts`.
 */
export function installNotificationActions(
  handle: IosNativeRuntimeHandle,
  servers: () => ServerContext,
): void {
  const g = globalThis as Globals;
  const deps = {
    app: handle,
    servers,
    send: async (request: { url: string; body: string }) => {
      const res = await fetch(request.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: request.body,
      });
      return res.ok;
    },
  };
  const run = (
    userInfo: string,
    actionId: string,
    done?: (outcome: NotificationActionOutcome) => void,
  ) => {
    void handleNotificationAction(deps, userInfo, actionId).then(
      (outcome) => {
        console.log(`notification action ${actionId}: ${outcome}`);
        done?.(outcome);
      },
      () => done?.('ignored'),
    );
  };
  g.__laikaNotificationAction = run;
  const pending = g.__laikaTakeNotificationAction?.();
  if (pending) {
    try {
      const { userInfo, actionId } = JSON.parse(pending) as {
        userInfo?: unknown;
        actionId?: unknown;
      };
      if (typeof actionId === 'string') {
        run(
          typeof userInfo === 'string' ? userInfo : JSON.stringify(userInfo),
          actionId,
        );
      }
    } catch {
      /* a malformed hand-over: nothing to do */
    }
  }
}
