import {
  SCENARIOS_BY_ID,
  scenarioId as makeScenarioId,
  scenarioTimestamp,
} from "@laika/client/client-core/scenarios";
import {
  MemoryDatabaseAdapter,
  setPlatformOptionsForTesting,
} from "@/chat/web-chat.platform";
import { registerServiceWorker } from "@/pwa";
import { mountWebApp } from "@/web.app";
import "@/index.css";

const container = document.getElementById("root");
if (!container) throw new Error("#root missing from index.html");

const scenarioKey =
  typeof window !== "undefined"
    ? new URLSearchParams(window.location.search).get("scenario")
    : null;
const scenario = scenarioKey ? SCENARIOS_BY_ID[scenarioKey] : undefined;

if (scenario) {
  void (async () => {
    const database = new MemoryDatabaseAdapter();
    const seed = scenario.seed ?? [];
    for (let i = 0; i < seed.length; i++) {
      const m = seed[i]!;
      await database.createMessageWithId(
        makeScenarioId(i + 1),
        m.type ?? "text",
        m.content,
        m.role,
        new Date(scenarioTimestamp(i + 1)).toISOString(),
        m.metadata ? JSON.stringify(m.metadata) : undefined,
      );
    }
    setPlatformOptionsForTesting({
      database,
      apiBaseUrl: "https://scenario.laika.test/api",
      openStream: (_url, h) => {
        setTimeout(() => {
          h.onOpen();
          h.onEvent("replay", JSON.stringify({ total: 0 }));
          h.onEvent("live", JSON.stringify({ at: scenarioTimestamp(9999) }));
        }, 0);
        return { close: () => {} };
      },
    });
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(
        typeof input === "string" ? input : (input as { url?: string })?.url,
      );
      const doc = Object.entries(scenario.documents ?? {}).find(([suffix]) =>
        url.includes(suffix),
      );
      if (doc) {
        return new Response(doc[1], {
          status: 200,
          headers: { "content-type": "text/markdown" },
        });
      }
      return realFetch(input as RequestInfo, init);
    }) as typeof fetch;
    mountWebApp(container);
  })();
} else {
  mountWebApp(container);
  registerServiceWorker();
}
