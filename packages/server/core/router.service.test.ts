import { Effect, Layer } from "effect";
import { Classifier } from "./classifier.service";
import { DecisionModel } from "./decision-model.service";
import { Router, type RouteCandidate } from "./router.service";

// The router's rules, with both tiers stubbed: what MiniLM ranked and what
// the DecisionModel answered are given, so only the hand-over is under test.

type Answer = { readonly choice: string; readonly confidence: number };

const route = (
  candidates: ReadonlyArray<RouteCandidate>,
  decision: Answer | "fails" | "off",
) => {
  const ClassifierStub = Layer.succeed(Classifier)({
    available: true,
    threshold: 0.55,
    classify: () => Effect.succeed(candidates),
  } as unknown as typeof Classifier.Service);
  const DecisionStub = Layer.succeed(DecisionModel)({
    available: decision !== "off",
    ask: () =>
      decision === "fails" || decision === "off"
        ? Effect.fail({ tag: "Timeout", message: "no answer" })
        : Effect.succeed({
            intent: { type: "choice", probabilities: {}, ...decision },
          }),
  } as unknown as typeof DecisionModel.Service);
  return Effect.runPromise(
    Effect.gen(function* () {
      const router = yield* Router;
      yield* router.register("lights.control", ["turn on the lights"]);
      yield* router.register("tasks.manage", ["add a task"]);
      return yield* router.route("what is left to book for my trip?");
    }).pipe(
      Effect.provide(
        Router.layer.pipe(
          Layer.provide(Layer.merge(ClassifierStub, DecisionStub)),
        ),
      ),
    ),
  );
};

const weak = [
  { id: "lights.control", score: 0.62 },
  { id: "tasks.manage", score: 0.41 },
];

describe("Router", () => {
  it("trusts MiniLM alone above the fast path", async () => {
    const d = await route([{ id: "lights.control", score: 0.93 }], {
      choice: "tasks.manage",
      confidence: 1,
    });
    expect(d).toMatchObject({ id: "lights.control", via: "minilm" });
  });

  it("takes a confident DecisionModel answer over a weak MiniLM match", async () => {
    const d = await route(weak, { choice: "tasks.manage", confidence: 0.9 });
    expect(d).toMatchObject({ id: "tasks.manage", via: "decision" });
    const none = await route(weak, { choice: "none", confidence: 0.9 });
    expect(none.id).toBeNull();
  });

  it("matches nothing when the DecisionModel is unsure and names another handler", async () => {
    const other = await route(weak, { choice: "tasks.manage", confidence: 0.4 });
    expect(other.id).toBeNull();
    const none = await route(weak, { choice: "none", confidence: 0.45 });
    expect(none.id).toBeNull();
    // The ranking stays, for IntentionUnknownEvent.
    expect(none.candidates).toEqual(weak);
  });

  it("keeps a weak MiniLM match when the unsure DecisionModel names the same handler", async () => {
    const d = await route(weak, { choice: "lights.control", confidence: 0.45 });
    expect(d).toMatchObject({ id: "lights.control", via: "minilm", confidence: 0.62 });
  });

  it("matches nothing when both are unsure and MiniLM is under its threshold", async () => {
    const d = await route([{ id: "lights.control", score: 0.5 }], {
      choice: "lights.control",
      confidence: 0.45,
    });
    expect(d.id).toBeNull();
  });

  it("lets MiniLM's threshold decide when the DecisionModel fails or is off", async () => {
    expect((await route(weak, "fails")).id).toBe("lights.control");
    expect((await route(weak, "off")).id).toBe("lights.control");
  });
});
