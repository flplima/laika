/**
 * `APP_BACKGROUNDED` (iPhone): the stream closes when the app leaves the
 * screen and is not opened again until it is back. The server sends a
 * device push only while the device has no open stream, so a stream
 * reopened in the background (the reconnect timer firing while a call or a
 * notification's button keeps the app awake) would mute every later push.
 */
import { afterEach, beforeEach, test, vi } from "vitest";
import assert from "node:assert/strict";

import { Message } from "../../../view/chat.model";
import type { Scenario } from "../../scenarios";
import {
  goneLive,
  msg,
  replayStarted,
  startDriver,
  type Driver,
  type Step,
} from "./app.golden.harness";

const NOW = Date.UTC(2026, 6, 2, 12, 0, 0);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

const EMPTY: Scenario = { id: "background", title: "", description: "" };

const run = async (driver: Driver, steps: ReadonlyArray<Step>) => {
  for (const step of steps) await driver.apply(step);
};

const live: Step[] = [{ kind: "open" }, replayStarted(0), goneLive];
const background = msg(Message.BackgroundedApp());
const foreground = msg(Message.ForegroundedApp());

const openStreams = (driver: Driver) =>
  driver.fakes.connections.filter((c) => c.open).length;

const withDriver = async (fn: (driver: Driver) => Promise<void>) => {
  const driver = await startDriver(EMPTY);
  try {
    await fn(driver);
  } finally {
    await driver.dispose();
  }
};

test("backgrounded while live: the stream closes and no retry reopens it", async () => {
  await withDriver(async (driver) => {
    await run(driver, live);
    assert.equal(driver.model().connection._tag, "Connected");
    assert.equal(openStreams(driver), 1);
    await run(driver, [background]);
    assert.equal(openStreams(driver), 0);
    assert.equal(driver.model().connection._tag, "Disconnected");
    const opened = driver.fakes.connections.length;
    await run(driver, [{ kind: "tick", ms: 60_000 }]);
    assert.equal(driver.fakes.connections.length, opened, "no stream opened in the background");
  });
});

test("iOS closing the stream first, then the background: still no reconnect", async () => {
  await withDriver(async (driver) => {
    await run(driver, [...live, { kind: "drop" }, background]);
    assert.equal(driver.model().connection._tag, "Disconnected");
    const opened = driver.fakes.connections.length;
    // Past the 3 s reconnect the drop had armed.
    await run(driver, [{ kind: "tick", ms: 30_000 }]);
    assert.equal(driver.fakes.connections.length, opened);
    assert.equal(openStreams(driver), 0);
  });
});

test("the background, then iOS's error on the closed stream: stays away", async () => {
  await withDriver(async (driver) => {
    await run(driver, [...live, background, { kind: "drop" }]);
    const opened = driver.fakes.connections.length;
    await run(driver, [{ kind: "tick", ms: 30_000 }]);
    assert.equal(driver.fakes.connections.length, opened);
  });
});

test("back in the foreground: it reconnects and catches up", async () => {
  await withDriver(async (driver) => {
    await run(driver, [...live, background, { kind: "tick", ms: 10_000 }]);
    const opened = driver.fakes.connections.length;
    await run(driver, [foreground]);
    assert.equal(driver.fakes.connections.length, opened + 1);
    await run(driver, live);
    assert.equal(driver.model().connection._tag, "Connected");
    assert.equal(openStreams(driver), 1);
  });
});

test("backgrounded while connecting: the stream is not opened until the foreground", async () => {
  await withDriver(async (driver) => {
    // Offline first, so the boot ends in `disconnected` with a retry armed.
    await run(driver, [{ kind: "faults", faults: { offline: true } }, { kind: "tick", ms: 10_000 }]);
    await run(driver, [{ kind: "faults", faults: { offline: false } }, background]);
    const opened = driver.fakes.connections.length;
    await run(driver, [{ kind: "tick", ms: 30_000 }]);
    assert.equal(driver.fakes.connections.length, opened);
    await run(driver, [foreground, ...live]);
    assert.equal(driver.model().connection._tag, "Connected");
  });
});

test("a message written in the background waits in the queue and goes on the foreground", async () => {
  await withDriver(async (driver) => {
    await run(driver, [
      ...live,
      background,
      msg(Message.ChangedDraft({ value: "later" })),
      msg(Message.SubmittedDraft()),
    ]);
    const posted = driver.fakes.posts.length;
    await run(driver, [{ kind: "tick", ms: 10_000 }]);
    assert.equal(driver.fakes.posts.length, posted, "nothing posted in the background");
    await run(driver, [foreground, ...live]);
    assert.ok(driver.fakes.posts.length > posted, "posted once back");
  });
});
