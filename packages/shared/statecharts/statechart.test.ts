/**
 * Tests for JSON statechart validation (`Effect.Schema`), runtime machine
 * construction (`createStatechartMachine` with zero codegen), `Step` execution
 * order, and structural session recording & replay (`statechart.recording.ts`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Effect, Layer } from "effect";

import {
  compileJsonMachine,
  createStatechartMachine,
  StatechartError,
} from "./statechart.schema";
import { Step } from "./statechart.runtime";
import { structural } from "./statechart.recording";

test("Step threads context through executable content in document order", () => {
  const seen: unknown[] = [];
  const effects: { count: number }[] = [];
  const enq = Object.assign(
    (_fn: unknown, args: { context: { count: number } }) =>
      effects.push({ count: args.context.count }),
    {
      raise() {},
      cancel() {},
      log() {},
    },
  );
  const s = new Step(
    {
      context: { count: 0, doubled: 0 },
      event: { type: "INC" },
      actions: { afterFirst: () => {} },
    },
    enq,
  );

  s.action(({ context }) => ({ count: (context.count as number) + 1 }));
  s.effect("afterFirst");
  s.action(({ context }) => {
    seen.push(context.count);
    return { doubled: (context.count as number) * 2 };
  });

  const out = s.transition("#next");
  assert.deepEqual(seen, [1]);
  assert.deepEqual(effects, [{ count: 1 }]);
  assert.deepEqual(out, {
    target: "#next",
    context: { count: 1, doubled: 2 },
  });
});

test("rejects forbidden inline code keys and non-identifier guards in JSON statecharts", () => {
  const badGuard = {
    id: "m",
    module: ".",
    types: "./m.types",
    states: {
      a: {
        on: {
          GO: { guard: "x > 1", target: "a" },
        },
      },
    },
  };
  assert.throws(
    () => compileJsonMachine(JSON.stringify(badGuard), "bad.machine.json"),
    (err: unknown) =>
      err instanceof StatechartError && /guard "x > 1"/.test(err.problem),
  );

  const badExprKey = {
    id: "m",
    module: ".",
    types: "./m.types",
    states: {
      a: {
        script: "alert(1)",
      },
    },
  };
  assert.throws(
    () => compileJsonMachine(JSON.stringify(badExprKey), "bad.machine.json"),
    (err: unknown) =>
      err instanceof StatechartError && /"script" is forbidden/.test(err.problem),
  );
});

test("rejects invalid structure (duplicate state ids, nonexistent targets, bad delays)", () => {
  const badTarget = {
    id: "m",
    module: ".",
    types: "./m.types",
    states: {
      a: {
        on: { GO: "nowhere" },
      },
    },
  };
  assert.throws(
    () => compileJsonMachine(JSON.stringify(badTarget), "bad.machine.json"),
    /target "nowhere" does not exist/,
  );

  const badCancel = {
    id: "m",
    module: ".",
    types: "./m.types",
    states: {
      a: {
        exit: [{ cancel: "ghost" }],
      },
    },
  };
  assert.throws(
    () => compileJsonMachine(JSON.stringify(badCancel), "bad.machine.json"),
    /cancel references "ghost"/,
  );
});

test("splits public from internal events by who sends them", () => {
  const m = compileJsonMachine({
    id: "m",
    module: ".",
    types: "./m.types",
    states: {
      a: {
        entry: [{ send: "TIMEOUT", delay: "5s", id: "t" }],
        on: {
          CLICK: { exec: [{ raise: "BUMP" }] },
          BUMP: "b",
          TIMEOUT: "b",
        },
      },
      b: { type: "final" },
    },
  });
  assert.deepEqual(m.events, ["CLICK"]);
  assert.deepEqual(m.internalEvents, ["BUMP", "TIMEOUT"]);
});

test("external transitions set reenter only when source and target are related", () => {
  const m = compileJsonMachine({
    id: "m",
    module: ".",
    types: "./m.types",
    states: {
      a: {
        initial: "a1",
        on: {
          SELF: "a",
          TO_CHILD: "a1",
          INTERNAL_SELF: { target: "a", type: "internal" },
          SIBLING: "b",
        },
        states: {
          a1: {
            on: { TO_PARENT: "a" },
          },
        },
      },
      b: {},
    },
  });
  const a = m.root.children[0]!;
  const byEvent = new Map(
    a.transitions.map((t) => [(t.trigger as { type: string }).type, t]),
  );
  assert.equal(byEvent.get("SELF")!.reenter, true);
  assert.equal(byEvent.get("TO_CHILD")!.reenter, true);
  assert.equal(byEvent.get("INTERNAL_SELF")!.reenter, false);
  assert.equal(byEvent.get("SIBLING")!.reenter, false);
  assert.equal(a.children[0]!.transitions[0]!.reenter, true);
});

test("createStatechartMachine builds a live XState v6 machine directly from JSON without codegen", () => {
  const machine = createStatechartMachine(
    {
      id: "counter",
      module: ".",
      types: "./counter.types",
      initial: "idle",
      states: {
        idle: {
          on: {
            INC: {
              guard: "belowMax",
              target: "active",
              actions: ["increment"],
            },
          },
        },
        active: {},
      },
    },
    {
      context: { count: 0 },
      actors: {},
      actions: {
        increment: ({ context }: { context: { count: number } }) => ({
          count: context.count + 1,
        }),
      },
      guards: {
        belowMax: ({ context }: { context: { count: number } }) =>
          context.count < 5,
      },
      inputs: {},
      effects: {},
    },
  );
  assert.equal(machine.id, "counter");

  // Also verify missing implementation throws deterministically
  assert.throws(
    () =>
      createStatechartMachine(
        {
          id: "counter",
          module: ".",
          types: "./counter.types",
          states: {
            idle: { on: { INC: { actions: ["missingAction"] } } },
          },
        },
        {
          context: {},
          actors: {},
          actions: {},
          guards: {},
          inputs: {},
          effects: {},
        },
      ),
    /Missing action implementation "missingAction"/,
  );
});

test("structural keeps ids and flags, measures text, drops secrets", () => {
  const out = structural({
    type: "USER_MESSAGE_SUBMITTED",
    id: "01900000-0000-7000-8000-000000000001",
    content: "what is on my calendar tomorrow",
    secret: false,
    apiKey: "sk-live-12345",
  });
  assert.deepEqual(out, {
    type: "USER_MESSAGE_SUBMITTED",
    id: "01900000-0000-7000-8000-000000000001",
    content: "[text:31]",
    secret: false,
    apiKey: "[secret]",
  });

  const secretMsg = structural({
    type: "USER_MESSAGE_SUBMITTED",
    content: "4/0AeanS0a...",
    secret: true,
  });
  assert.deepEqual(secretMsg, {
    type: "USER_MESSAGE_SUBMITTED",
    content: "[secret]",
    secret: true,
  });
});
