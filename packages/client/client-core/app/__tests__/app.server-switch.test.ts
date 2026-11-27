/**
 * The app machine's SERVER_CHANGED: a move to another server drops the
 * stream and connects again at once (no RECONNECT_DELAY wait), from
 * `online` and from `disconnected`; a change that is not a move only names
 * the node; the node shows only with two or more servers. The directory
 * also hears about a lost connection and a foregrounded app (`choose`).
 *
 * Runs the real actor on the golden harness's fakes, plus a fake directory.
 */
import { afterEach, expect, test } from "vitest";
import { Effect, Layer, Queue, Stream } from "effect";

import {
  startAppActor,
  toChatModel,
  type AppActorHandle,
} from "../../app-machine";
import { SCENARIOS_BY_ID } from "../../scenarios";
import {
  ServerDirectory,
  type ServerChange,
  type ServerChoice,
} from "../../services/server-directory.service";
import { Fakes } from "./app.golden.harness";

const B = "https://laika-b.example.ts.net/api";

const fakeDirectory = () => {
  let push: ((c: ServerChange) => void) | null = null;
  let chosen = 0;
  const choice: ServerChoice = {
    baseUrl: "https://laika-a.example.ts.net/api",
    node: "node-a",
    capabilities: [],
    multiple: true,
  };
  const directory: ServerDirectory["Service"] = {
    snapshot: () => choice,
    current: Effect.sync(() => choice),
    servers: () => [choice.baseUrl, B],
    setServers: () => Effect.void,
    choose: Effect.sync(() => {
      chosen++;
      return choice;
    }),
    watch: Stream.callback<ServerChange>((queue) =>
      Effect.sync(() => {
        push = (c) => Queue.offerUnsafe(queue, c);
      }),
    ),
  };
  return {
    directory,
    chosen: () => chosen,
    change: (c: Partial<ServerChange>) =>
      push?.({ ...choice, moved: false, ...c }),
  };
};

const turn = () => new Promise<void>((r) => setImmediate(r));
const settle = async () => {
  for (let i = 0; i < 30; i++) await turn();
};

let handle: AppActorHandle | null = null;
afterEach(async () => {
  handle?.stop();
  handle = null;
  await settle();
});

const boot = async () => {
  const fakes = new Fakes(SCENARIOS_BY_ID["empty"]!);
  const dir = fakeDirectory();
  handle = startAppActor(
    Layer.merge(fakes.layer(), ServerDirectory.layer(dir.directory)),
  );
  await settle();
  fakes.live()?.handlers.onOpen();
  await settle();
  const model = () => toChatModel(handle!.actor.getSnapshot());
  return { fakes, dir, model };
};

test("a move while connected drops the stream and connects again at once", async () => {
  const { fakes, dir, model } = await boot();
  expect(model().connection._tag).toBe("Connected");
  expect(fakes.connections).toHaveLength(1);
  expect(model().serverNode).toBeUndefined();

  dir.change({ baseUrl: B, node: "node-b", moved: true });
  await settle();
  expect(fakes.connections).toHaveLength(2);
  expect(fakes.connections[0]!.open).toBe(false);
  expect(fakes.connections[1]!.open).toBe(true);
  expect(model().connection._tag).toBe("ConnectingToServer");
  expect(model().serverNode).toBe("node-b");
});

test("a change that is not a move only names the node", async () => {
  const { fakes, dir, model } = await boot();
  dir.change({ node: "node-a", moved: false });
  await settle();
  expect(fakes.connections).toHaveLength(1);
  expect(model().connection._tag).toBe("Connected");
  expect(model().serverNode).toBe("node-a");
});

test("one server in the list: no node shows", async () => {
  const { dir, model } = await boot();
  dir.change({ node: "node-a", multiple: false });
  await settle();
  expect(model().serverNode).toBeUndefined();
});

test("disconnected: asks the directory, and a move reconnects without waiting", async () => {
  const { fakes, dir, model } = await boot();
  const chosenBefore = dir.chosen();
  fakes.live()?.handlers.onError(new Error("dropped"));
  await settle();
  expect(model().connection._tag).toBe("Disconnected");
  expect(dir.chosen()).toBe(chosenBefore + 1);

  dir.change({ baseUrl: B, node: "node-b", moved: true });
  await settle();
  expect(fakes.connections).toHaveLength(2);
  expect(model().connection._tag).toBe("ConnectingToServer");
});

test("foregrounding the app asks the directory to choose again", async () => {
  const { dir } = await boot();
  const before = dir.chosen();
  handle!.actor.send({ type: "APP_FOREGROUNDED", data: {} } as never);
  await settle();
  expect(dir.chosen()).toBe(before + 1);
});
