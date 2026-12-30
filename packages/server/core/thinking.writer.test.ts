import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { TestConfigLayer } from "../tests/test-runtime";
import { Events, type ServerEvent } from "../events/events.service";
import { withCausation } from "../runtime/runtime.causation";
import { MESSAGE_STREAM_EVENT_TYPE, Thinking } from "./thinking.service";

/** The draft of an answer on the bus: newest text, never too often, never stored. */

const setup = () => {
  const published: ServerEvent[] = [];
  const emitted: unknown[] = [];
  const layer = Thinking.Default.pipe(
    Layer.provide(
      Layer.succeed(Events)({
        publish: (event: ServerEvent) => Effect.sync(() => void published.push(event)),
        emit: (event: unknown) => Effect.sync(() => void emitted.push(event)),
      } as unknown as typeof Events.Service),
    ),
    Layer.provide(TestConfigLayer({})),
  );
  const writer = () =>
    Effect.runPromise(
      withCausation("cause-1", Thinking.use((t) => t.writer)).pipe(Effect.provide(layer)),
    );
  const texts = () => published.map((e) => (e.data as { text: string }).text);
  return { published, emitted, writer, texts };
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Thinking.writer", () => {
  it("broadcasts the first text at once, under the caller's causation, and stores nothing", async () => {
    const t = setup();
    const draft = await t.writer();
    draft.push("Olá");
    expect(t.texts()).toEqual(["Olá"]);
    expect(t.published[0]).toMatchObject({
      type: MESSAGE_STREAM_EVENT_TYPE,
      causationId: "cause-1",
      source: "server",
    });
    expect(t.emitted).toEqual([]);
  });

  it("sends only the newest text of a burst, a moment later", async () => {
    const t = setup();
    const draft = await t.writer();
    draft.push("a");
    draft.push("ab");
    draft.push("abc");
    expect(t.texts()).toEqual(["a"]);
    await wait(120);
    expect(t.texts()).toEqual(["a", "abc"]);
  });

  it("takes a draft back with an empty text, and repeats nothing", async () => {
    const t = setup();
    const draft = await t.writer();
    draft.push("a");
    draft.push("a");
    await wait(80);
    draft.push("");
    expect(t.texts()).toEqual(["a", ""]);
  });

  it("sends nothing once closed, a text still waiting included", async () => {
    const t = setup();
    const draft = await t.writer();
    draft.push("a");
    draft.push("ab");
    await Effect.runPromise(draft.close);
    draft.push("abc");
    await wait(120);
    expect(t.texts()).toEqual(["a"]);
  });
});
