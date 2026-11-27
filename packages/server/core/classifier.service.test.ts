import { Effect } from "effect";
import { Classifier } from "./classifier.service";

// The Xenova model is large and downloaded on first use. When it loads,
// classify() returns real cosine scores; when it can't (offline CI), the
// classifier is intentionally inert — register() no-ops and classify() returns
// [] so messages route to the conversational fallback rather than matching on a
// meaningless embedding. Tests branch on `c.available` to cover both.

const run = <A, E>(effect: Effect.Effect<A, E, Classifier>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(Classifier.Default)));

describe("Classifier", () => {
  it("starts with no intents", async () => {
    const ids = await run(
      Effect.gen(function* () {
        const c = yield* Classifier;
        return yield* c.ids();
      }),
    );
    expect(ids).toEqual([]);
  });

  it("register adds intents and classify returns sorted scores (when the model loaded)", async () => {
    const { available, out } = await run(
      Effect.gen(function* () {
        const c = yield* Classifier;
        yield* c.register("english.translate", [
          "translate this to portuguese",
          "how do you say hello in french",
        ]);
        yield* c.register("weather.current", [
          "what's the weather",
          "is it raining",
        ]);
        const out = yield* c.classify("what is the weather like today");
        return { available: c.available, out };
      }),
    );
    if (!available) {
      // No model → classifier is inert (fail-safe to conversational fallback).
      expect(out).toEqual([]);
      return;
    }
    expect(out.length).toBeGreaterThanOrEqual(2);
    expect(out[0].id).toBe("weather.current");
    expect(out[0].score).toBeGreaterThanOrEqual(out[1].score);
  });

  it("clear removes all intents", async () => {
    const ids = await run(
      Effect.gen(function* () {
        const c = yield* Classifier;
        yield* c.register("a", ["foo"]);
        yield* c.register("b", ["bar"]);
        yield* c.clear();
        return yield* c.ids();
      }),
    );
    expect(ids).toEqual([]);
  });
});
