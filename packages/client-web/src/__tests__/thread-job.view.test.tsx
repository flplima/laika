// A thread that waits for a background job, in the web app: the real app
// and view over the fake server. Its card says `⏳ <job title>` and the
// job's last line, keeps its ✕, and goes back to its usual line when the
// job's end resumes the thread. A job's start and end (paths, output) are
// never drawn.
import { afterEach, expect, test } from "vitest";
import { screen, waitFor } from "@testing-library/dom";
import userEvent from "@testing-library/user-event";

import {
  SCENARIOS_BY_ID,
  liveMessage,
  type WireEvent,
} from "@laika/client/client-core/scenarios";
import { mountWebApp } from "@/web.app";
import { mountScenario, type ScenarioHandle } from "@/testing/mount-scenario";

const WAIT = { timeout: 5000 };

let handle: ScenarioHandle | null = null;
afterEach(() => {
  handle?.restore();
  handle = null;
});

const threadEvent = (type: string, data: Record<string, unknown>): WireEvent =>
  ({
    ...liveMessage({ content: "", role: "assistant" }),
    type,
    data,
  }) as WireEvent;

const metaOf = (card: Element) =>
  card.querySelector(".thread-card__meta")?.textContent ?? "";

test("a thread waiting for a job shows the job and its progress, then runs again", async () => {
  const start = threadEvent("ThreadStartedEvent", {
    title: "Render the video",
    name: "render",
    goal: "Render the video",
  });
  const threadId = start.id;
  handle = await mountScenario({
    ...SCENARIOS_BY_ID["empty"]!,
    replay: () => [
      start,
      threadEvent("ThreadStepEvent", {
        threadId,
        index: 0,
        toolCalls: [{ name: "start_job", args: {}, result: "{}" }],
      }),
    ],
  });
  mountWebApp();

  await waitFor(
    () => expect(document.querySelector(".thread-card")).toBeTruthy(),
    WAIT,
  );
  const card = document.querySelector(".thread-card")!;
  expect(metaOf(card)).toBe("1 step · start_job");

  const jobId = "job-1";
  // What a server older than this never sends, and one never sends a client.
  handle.push(
    threadEvent("ThreadJobStartedEvent", {
      threadId,
      run: 0,
      kind: "script",
      skill: "video",
      script: "render.sh",
      args: [],
      title: "render",
      outputPath: "/srv/secret/output.log",
      filesDir: "/srv/secret/files",
      timeoutMs: 1000,
    }),
  );
  handle.push(
    threadEvent("ThreadJobAwaitedEvent", {
      threadId,
      run: 0,
      jobId,
      handoff: "I wait for the render.",
      title: "Render 4K",
    }),
  );
  await waitFor(() => expect(metaOf(card)).toBe("⏳ Render 4K"), WAIT);
  // Still running: ✕ stops it, and it is not in "Needs you".
  expect(card.className).toContain("thread-card--running");
  expect(
    screen.getByRole("button", { name: 'Stop "Render the video"' }),
  ).toBeTruthy();

  handle.push(
    threadEvent("ThreadJobProgressEvent", {
      threadId,
      jobId,
      line: "frame 120/300",
    }),
  );
  await waitFor(
    () => expect(metaOf(card)).toBe("⏳ Render 4K · frame 120/300"),
    WAIT,
  );

  // The sheet shows the job and its line too.
  await userEvent.click(card.querySelector(".thread-card__text")!);
  await waitFor(
    () =>
      expect(document.querySelector(".chat__thinking")?.textContent).toBe(
        "⏳ Render 4K · frame 120/300",
      ),
    WAIT,
  );

  const result = threadEvent("ThreadMessageSentEvent", {
    threadId,
    content: "Your background job ended: ok",
    jobId,
  });
  handle.push(
    threadEvent("ThreadJobFinishedEvent", {
      jobId,
      threadId,
      outcome: "ok",
      exitCode: 0,
      tail: "secret output",
      files: ["/srv/secret/files/out.mp4"],
      durationMs: 10,
    }),
  );
  handle.push(result);
  handle.push(
    threadEvent("ThreadResumedEvent", {
      threadId,
      run: 1,
      messageIds: [result.id],
    }),
  );
  await waitFor(() => expect(metaOf(card)).toBe("1 step · start_job"), WAIT);
  expect(document.body.textContent).not.toContain("/srv/secret");
});

test("reloaded: a thread whose job ended long ago shows no job", async () => {
  const start = threadEvent("ThreadStartedEvent", {
    title: "Render",
    name: "render",
    goal: "Render",
  });
  const threadId = start.id;
  const result = threadEvent("ThreadMessageSentEvent", {
    threadId,
    content: "ended",
    jobId: "j",
  });
  handle = await mountScenario({
    ...SCENARIOS_BY_ID["empty"]!,
    replay: () => [
      start,
      threadEvent("ThreadJobAwaitedEvent", {
        threadId,
        run: 0,
        jobId: "j",
        handoff: "",
        title: "Render 4K",
      }),
      threadEvent("ThreadJobProgressEvent", {
        threadId,
        jobId: "j",
        line: "99%",
      }),
      result,
      threadEvent("ThreadResumedEvent", {
        threadId,
        run: 1,
        messageIds: [result.id],
      }),
      threadEvent("ThreadCompletedEvent", {
        threadId,
        run: 1,
        answer: "done",
        stopReason: "completed",
      }),
    ],
  });
  mountWebApp();
  await waitFor(
    () => expect(document.querySelector(".thread-card")).toBeTruthy(),
    WAIT,
  );
  await waitFor(
    () =>
      expect(metaOf(document.querySelector(".thread-card")!)).toBe(
        "✓ done · 0 steps",
      ),
    WAIT,
  );
});
