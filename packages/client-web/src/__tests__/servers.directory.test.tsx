// The web client and several servers: it starts on the origin that served
// it, adopts `GET /api/servers` when that names two or more, uses the
// highest-priority one that answers, and names the node in the chat. With
// no list (the other scenario tests) nothing changes.
import { afterEach, expect, test } from "vitest";
import { screen, waitFor } from "@testing-library/dom";

import { SCENARIOS_BY_ID } from "@laika/client/client-core/scenarios";
import { mountWebApp } from "@/web.app";
import { mountScenario, type ScenarioHandle } from "@/testing/mount-scenario";

const A = "https://laika-a.example.ts.net";
const B = "https://laika-b.example.ts.net";

let handle: ScenarioHandle | null = null;
afterEach(() => {
  handle?.restore();
  handle = null;
});

test("/api/servers with two: stays on its own origin when it is the first, and names it", async () => {
  handle = await mountScenario(SCENARIOS_BY_ID["empty"]!, {
    servers: {
      node: "node-a",
      origins: [A, B],
      nodes: { [A]: "node-a", [B]: "node-b" },
    },
  });
  const { container } = mountWebApp();
  await waitFor(() =>
    expect(container.querySelector(".chat__server")?.textContent).toBe(
      "node-a",
    ),
  );
  // Never left the page's own origin: one stream, same-origin.
  expect(handle.openedUrls).toHaveLength(1);
  expect(handle.openedUrls[0]).toMatch(
    /^https:\/\/scenario\.laika\.test\/api\/events/,
  );
});

test("/api/servers with two, the first down: moves to the second and reconnects there", async () => {
  handle = await mountScenario(SCENARIOS_BY_ID["empty"]!, {
    servers: {
      node: "node-a",
      origins: [A, B],
      nodes: { [A]: "node-a", [B]: "node-b" },
      down: [A],
    },
  });
  const { container } = mountWebApp();
  await waitFor(() =>
    expect(handle!.openedUrls.at(-1)).toMatch(
      /^https:\/\/laika-b\.example\.ts\.net\/api\/events/,
    ),
  );
  await waitFor(() =>
    expect(container.querySelector(".chat__server")?.textContent).toBe(
      "node-b",
    ),
  );
  expect(screen.getByText("node-b")).toBeInTheDocument();
});

test("no list: no probe, no label", async () => {
  handle = await mountScenario(SCENARIOS_BY_ID["empty"]!);
  const { container } = mountWebApp();
  await waitFor(() => expect(handle!.isStreamOpen()).toBe(true));
  expect(container.querySelector(".chat__server")).toBeNull();
  expect(handle.openedUrls).toHaveLength(1);
});
