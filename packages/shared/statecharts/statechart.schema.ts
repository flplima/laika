/**
 * Plain-JSON Statechart Schema (`Effect.Schema`), Validator, and Runtime Machine Builder.
 *
 * Statechart specs (the `*MachineSpec` objects in `<domain>.machine.ts`) use XState-standard keys
 * (`id`, `type`, `initial`, `on`, `always`, `entry`, `exit`, `invoke`, `onDone`,
 * `onError`, `states`) and are interpreted directly at runtime into typed
 * XState v6 + `@xstate/effect` state machines via `createStatechartMachine()` —
 * with ZERO `.machine.gen.ts` code generation.
 *
 * Strictly forbids inline code expressions (`expr`, `condExpr`, `script`,
 * `assign`): every guard, action, effect, input, and actor is a pure identifier
 * implemented in `<domain>.actions.ts` (XState pure context updates) and
 * `<domain>.effects.ts` (Effect services).
 */
import { Schema } from "effect";
import { types } from "xstate";
import { setupEffect } from "@xstate/effect";
import { Step } from "./statechart.runtime";

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const COND = /^!?[A-Za-z_][A-Za-z0-9_]*$/;
const DELAY = /^(\d+)(ms|s)$/;

export class StatechartError extends Error {
  constructor(
    readonly file: string,
    readonly line: number,
    readonly problem: string,
  ) {
    super(`${file}:${line}: ${problem}`);
    this.name = "StatechartError";
  }
}

// ── 1. Pure-TS SHA-256 (Browser + iOS JavaScriptCore + Node compatible) ────

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (n: number, x: number): number => (x >>> n) | (x << (32 - n));

export function sha256Hex12(input: string): string {
  const utf8 = new TextEncoder().encode(input);
  const bitLen = utf8.length * 8;
  const totalBytes = (((utf8.length + 8) >> 6) + 1) << 6;
  const buf = new Uint8Array(totalBytes);
  buf.set(utf8);
  buf[utf8.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(totalBytes - 4, bitLen >>> 0, false);
  view.setUint32(totalBytes - 8, Math.floor(bitLen / 0x100000000), false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < totalBytes; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(7, w[i - 15]!) ^ rotr(18, w[i - 15]!) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(17, w[i - 2]!) ^ rotr(19, w[i - 2]!) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(6, e) ^ rotr(11, e) ^ rotr(25, e);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(2, a) ^ rotr(13, a) ^ rotr(22, a);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  const hex = (n: number) => n.toString(16).padStart(8, "0");
  return (hex(h0) + hex(h1)).slice(0, 12);
}

// ── 2. Compiled Statechart AST Types ────────────────────────────────────────

export interface CompiledMachine {
  readonly file: string;
  readonly name: string;
  readonly version: string;
  readonly moduleDir: string;
  readonly typesModule: string;
  readonly hasInput: boolean;
  readonly data: readonly string[] | null;
  readonly rootParallel: boolean;
  readonly root: StateNode;
  readonly states: readonly StateNode[];
  readonly statePaths: readonly string[];
  readonly leafStatePaths: readonly string[];
  readonly events: readonly string[];
  readonly internalEvents: readonly string[];
  readonly actions: ReadonlyMap<string, Usage[]>;
  readonly guards: ReadonlyMap<string, Usage[]>;
  readonly effects: ReadonlyMap<string, Usage[]>;
  readonly inputs: ReadonlyMap<string, Usage[]>;
  readonly actors: readonly string[];
}

export type Usage =
  | { readonly kind: "event"; readonly type: string }
  | { readonly kind: "internal"; readonly type: string }
  | { readonly kind: "done"; readonly src: string }
  | { readonly kind: "error"; readonly src: string }
  | { readonly kind: "any" };

export interface StateNode {
  readonly id: string;
  readonly kind: "root" | "state" | "parallel" | "final";
  readonly initial: string | null;
  readonly entry: readonly Exec[];
  readonly exit: readonly Exec[];
  readonly invokes: readonly Invoke[];
  readonly transitions: readonly Transition[];
  readonly children: readonly StateNode[];
  readonly line: number;
}

export interface Invoke {
  readonly id: string;
  readonly src: string;
  readonly input: string | null;
  readonly line: number;
}

export type Trigger =
  | { readonly kind: "event"; readonly type: string }
  | { readonly kind: "done"; readonly invokeId: string; readonly src: string }
  | { readonly kind: "error"; readonly invokeId: string; readonly src: string }
  | { readonly kind: "eventless" };

export interface Cond {
  readonly guard: string;
  readonly negate: boolean;
}

export interface Transition {
  readonly trigger: Trigger;
  readonly cond: Cond | null;
  readonly target: string | null;
  readonly reenter: boolean;
  readonly body: readonly Exec[];
  readonly line: number;
}

export type Exec =
  | { readonly kind: "action"; readonly name: string }
  | { readonly kind: "effect"; readonly name: string }
  | { readonly kind: "raise"; readonly event: string }
  | {
      readonly kind: "send";
      readonly event: string;
      readonly delayMs: number | null;
      readonly id: string | null;
    }
  | { readonly kind: "cancel"; readonly sendId: string }
  | { readonly kind: "log"; readonly label: string }
  | {
      readonly kind: "if";
      readonly branches: readonly {
        readonly cond: Cond | null;
        readonly body: readonly Exec[];
      }[];
    };

// ── 3. Typed Statechart Spec & Effect.Schema (`<domain>.machine.ts`) ────────

export type GuardRef<G extends string = string> = G | `!${G}`;

export type JsonExecStep<
  A extends string = string,
  E extends string = string,
  G extends string = string,
> =
  | { readonly action: A }
  | { readonly effect: E }
  | { readonly raise: string }
  | {
      readonly send: string;
      readonly delay?: string;
      readonly id?: string;
    }
  | { readonly cancel: string }
  | { readonly log: string }
  | {
      readonly if: GuardRef<G>;
      readonly then: readonly JsonExecStep<A, E, G>[];
      readonly else?: readonly JsonExecStep<A, E, G>[];
    };

export interface JsonTransitionSpec<
  A extends string = string,
  E extends string = string,
  G extends string = string,
  S extends string = string,
> {
  readonly target?: S;
  readonly guard?: GuardRef<G>;
  readonly type?: "external" | "internal";
  readonly actions?: readonly A[];
  readonly effects?: readonly E[];
  readonly exec?: readonly JsonExecStep<A, E, G>[];
}

export type JsonTransitionOrArray<
  A extends string = string,
  E extends string = string,
  G extends string = string,
  S extends string = string,
> =
  | S
  | JsonTransitionSpec<A, E, G, S>
  | readonly JsonTransitionSpec<A, E, G, S>[];

export interface JsonInvokeSpec<
  A extends string = string,
  E extends string = string,
  G extends string = string,
  S extends string = string,
  Actor extends string = string,
  In extends string = string,
> {
  readonly id: string;
  readonly src: Actor;
  readonly input?: In;
  readonly onDone?: JsonTransitionOrArray<A, E, G, S>;
  readonly onError?: JsonTransitionOrArray<A, E, G, S>;
}

export interface JsonStateNodeSpec<
  A extends string = string,
  E extends string = string,
  G extends string = string,
  S extends string = string,
  Actor extends string = string,
  In extends string = string,
> {
  readonly type?: "compound" | "parallel" | "final" | "atomic";
  readonly initial?: S;
  readonly entry?: readonly JsonExecStep<A, E, G>[];
  readonly exit?: readonly JsonExecStep<A, E, G>[];
  readonly invoke?:
    | JsonInvokeSpec<A, E, G, S, Actor, In>
    | readonly JsonInvokeSpec<A, E, G, S, Actor, In>[];
  readonly always?: JsonTransitionOrArray<A, E, G, S>;
  readonly on?: Readonly<Record<string, JsonTransitionOrArray<A, E, G, S>>>;
  readonly states?: Readonly<
    Record<string, JsonStateNodeSpec<A, E, G, S, Actor, In>>
  >;
}

export interface StatechartSpec<
  A extends string = string,
  E extends string = string,
  G extends string = string,
  S extends string = string,
  Actor extends string = string,
  In extends string = string,
  CtxKey extends string = string,
> {
  readonly id: string;
  readonly description?: string;
  readonly module: string;
  readonly types: string;
  readonly hasInput?: boolean;
  readonly contextKeys?: readonly CtxKey[];
  readonly type?: "compound" | "parallel";
  readonly initial?: S;
  readonly entry?: readonly JsonExecStep<A, E, G>[];
  readonly exit?: readonly JsonExecStep<A, E, G>[];
  readonly invoke?:
    | JsonInvokeSpec<A, E, G, S, Actor, In>
    | readonly JsonInvokeSpec<A, E, G, S, Actor, In>[];
  readonly always?: JsonTransitionOrArray<A, E, G, S>;
  readonly on?: Readonly<Record<string, JsonTransitionOrArray<A, E, G, S>>>;
  readonly states: Readonly<
    Record<string, JsonStateNodeSpec<A, E, G, S, Actor, In>>
  >;
}

export type JsonMachineDefinition = StatechartSpec;

export const JsonExecStepSchema: Schema.Codec<JsonExecStep> = Schema.suspend(
  () =>
    Schema.Union([
      Schema.Struct({ action: Schema.String }),
      Schema.Struct({ effect: Schema.String }),
      Schema.Struct({ raise: Schema.String }),
      Schema.Struct({
        send: Schema.String,
        delay: Schema.optional(Schema.String),
        id: Schema.optional(Schema.String),
      }),
      Schema.Struct({ cancel: Schema.String }),
      Schema.Struct({ log: Schema.String }),
      Schema.Struct({
        if: Schema.String,
        then: Schema.Array(JsonExecStepSchema),
        else: Schema.optional(Schema.Array(JsonExecStepSchema)),
      }),
    ]),
);

export const JsonTransitionSpecSchema: Schema.Codec<JsonTransitionSpec> =
  Schema.Struct({
    target: Schema.optional(Schema.String),
    guard: Schema.optional(Schema.String),
    type: Schema.optional(Schema.Literals(["external", "internal"])),
    actions: Schema.optional(Schema.Array(Schema.String)),
    effects: Schema.optional(Schema.Array(Schema.String)),
    exec: Schema.optional(Schema.Array(JsonExecStepSchema)),
  });

export const JsonTransitionOrArraySchema: Schema.Codec<JsonTransitionOrArray> =
  Schema.Union([
    Schema.String,
    JsonTransitionSpecSchema,
    Schema.Array(JsonTransitionSpecSchema),
  ]);

export const JsonInvokeSpecSchema: Schema.Codec<JsonInvokeSpec> =
  Schema.Struct({
    id: Schema.String,
    src: Schema.String,
    input: Schema.optional(Schema.String),
    onDone: Schema.optional(JsonTransitionOrArraySchema),
    onError: Schema.optional(JsonTransitionOrArraySchema),
  });

export const JsonStateNodeSpecSchema: Schema.Codec<JsonStateNodeSpec> =
  Schema.suspend(() =>
    Schema.Struct({
      type: Schema.optional(
        Schema.Literals(["compound", "parallel", "final", "atomic"]),
      ),
      initial: Schema.optional(Schema.String),
      entry: Schema.optional(Schema.Array(JsonExecStepSchema)),
      exit: Schema.optional(Schema.Array(JsonExecStepSchema)),
      invoke: Schema.optional(
        Schema.Union([JsonInvokeSpecSchema, Schema.Array(JsonInvokeSpecSchema)]),
      ),
      always: Schema.optional(JsonTransitionOrArraySchema),
      on: Schema.optional(
        Schema.Record(Schema.String, JsonTransitionOrArraySchema),
      ),
      states: Schema.optional(
        Schema.Record(Schema.String, JsonStateNodeSpecSchema),
      ),
    }),
  );

export const JsonMachineSchema: Schema.Codec<JsonMachineDefinition> =
  Schema.Struct({
    id: Schema.String,
    description: Schema.optional(Schema.String),
    module: Schema.String,
    types: Schema.String,
    hasInput: Schema.optional(Schema.Boolean),
    contextKeys: Schema.optional(Schema.Array(Schema.String)),
    type: Schema.optional(Schema.Literals(["compound", "parallel"])),
    initial: Schema.optional(Schema.String),
    entry: Schema.optional(Schema.Array(JsonExecStepSchema)),
    exit: Schema.optional(Schema.Array(JsonExecStepSchema)),
    invoke: Schema.optional(
      Schema.Union([JsonInvokeSpecSchema, Schema.Array(JsonInvokeSpecSchema)]),
    ),
    always: Schema.optional(JsonTransitionOrArraySchema),
    on: Schema.optional(
      Schema.Record(Schema.String, JsonTransitionOrArraySchema),
    ),
    states: Schema.Record(Schema.String, JsonStateNodeSpecSchema),
  });

const FORBIDDEN_CODE_KEYS = new Set([
  "expr",
  "condExpr",
  "targetExpr",
  "eventExpr",
  "delayExpr",
  "script",
  "assign",
]);

function checkForbiddenKeys(value: unknown, file: string): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) checkForbiddenKeys(item, file);
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_CODE_KEYS.has(k)) {
      throw new StatechartError(
        file,
        1,
        `"${k}" is forbidden: statecharts are structure only; put code in <domain>.actions.ts or <domain>.effects.ts`,
      );
    }
    checkForbiddenKeys(v, file);
  }
}

// ── 4. Compiler (JSON spec → `CompiledMachine`) ──────────────────────

export function compileJsonMachine(
  rawOrObject: string | JsonMachineDefinition,
  file = "<inline.machine.json>",
): CompiledMachine {
  const rawString =
    typeof rawOrObject === "string"
      ? rawOrObject
      : JSON.stringify(rawOrObject);
  let parsed: unknown;
  if (typeof rawOrObject === "string") {
    try {
      parsed = JSON.parse(rawOrObject);
    } catch (err) {
      throw new StatechartError(file, 1, `Invalid JSON: ${(err as Error).message}`);
    }
  } else {
    parsed = rawOrObject;
  }

  checkForbiddenKeys(parsed, file);

  let def: JsonMachineDefinition;
  try {
    def = Schema.decodeUnknownSync(JsonMachineSchema)(parsed);
  } catch (err) {
    throw new StatechartError(
      file,
      1,
      `Schema validation failed: ${(err as Error).message}`,
    );
  }

  return new JsonCompiler(file, rawString, def).compile();
}

class JsonCompiler {
  private readonly statesById = new Map<string, StateNode>();
  private readonly parentOf = new Map<string, string | null>();
  private readonly actions = new Map<string, Usage[]>();
  private readonly guards = new Map<string, Usage[]>();
  private readonly effects = new Map<string, Usage[]>();
  private readonly inputs = new Map<string, Usage[]>();
  private readonly actors = new Set<string>();
  private readonly handledEvents = new Set<string>();
  private readonly raisedEvents = new Set<string>();
  private readonly sentIds = new Set<string>();
  private readonly cancelledIds = new Set<string>();

  constructor(
    private readonly file: string,
    private readonly raw: string,
    private readonly def: JsonMachineDefinition,
  ) {}

  private fail(problem: string): never {
    throw new StatechartError(this.file, 1, problem);
  }

  private ident(value: string, what: string): string {
    if (!IDENT.test(value)) {
      this.fail(`${what} "${value}" must be a valid TypeScript identifier`);
    }
    return value;
  }

  private cond(raw: string, usage: Usage): Cond {
    if (!COND.test(raw)) {
      this.fail(
        `guard "${raw}" must be a guard name or !guardName (no inline expressions)`,
      );
    }
    const negate = raw.startsWith("!");
    const guard = negate ? raw.slice(1) : raw;
    this.use(this.guards, guard, usage);
    return { guard, negate };
  }

  private use(map: Map<string, Usage[]>, name: string, usage: Usage): void {
    const list = map.get(name) ?? [];
    list.push(usage);
    map.set(name, list);
  }

  compile(): CompiledMachine {
    const name = this.ident(this.def.id, "id");
    const moduleDir = this.def.module;
    const typesModule = this.def.types;
    const hasInput = this.def.hasInput === true;
    const data = this.def.contextKeys
      ? this.def.contextKeys.map((k) => this.ident(k, "contextKeys entry"))
      : null;

    const rootParallel = this.def.type === "parallel";
    const rootChildren = Object.entries(this.def.states).map(([id, spec]) =>
      this.collectState(id, spec, null),
    );
    if (rootChildren.length === 0) {
      this.fail("machine must declare at least one state in `states`");
    }

    const rootInitial = rootParallel
      ? null
      : (this.def.initial ?? rootChildren[0]!.id);
    if (rootParallel && this.def.initial !== undefined) {
      this.fail("parallel root machine cannot have `initial`");
    }

    const rootInvokes = this.compileInvokes(this.def.invoke);
    const rootEntry = this.compileExecList(this.def.entry ?? [], {
      kind: "any",
    });
    const rootExit = this.compileExecList(this.def.exit ?? [], { kind: "any" });
    const rootTransitions = this.compileStateTransitions(
      null,
      this.def.always,
      this.def.on,
      this.def.invoke,
      rootInvokes,
    );

    const root: StateNode = {
      id: "(root)",
      kind: "root",
      initial: rootInitial,
      entry: rootEntry,
      exit: rootExit,
      invokes: rootInvokes,
      transitions: rootTransitions,
      children: rootChildren,
      line: 1,
    };

    this.checkTargets(root);

    for (const id of this.cancelledIds) {
      if (!this.sentIds.has(id)) {
        this.fail(
          `cancel references "${id}", which no send defines`,
        );
      }
    }

    const internalEvents = [...this.raisedEvents]
      .filter((e) => this.handledEvents.has(e))
      .sort();
    for (const r of this.raisedEvents) {
      if (!this.handledEvents.has(r)) {
        this.fail(
          `event "${r}" is raised/sent but no transition handles it`,
        );
      }
    }
    const internalSet = new Set(internalEvents);
    const events = [...this.handledEvents]
      .filter((e) => !internalSet.has(e))
      .sort();

    const version = sha256Hex12(this.raw);
    const statePaths: string[] = [];
    const leafStatePaths: string[] = [];
    const walkPaths = (n: StateNode, prefix: string): void => {
      for (const c of n.children) {
        const p = prefix ? `${prefix}.${c.id}` : c.id;
        statePaths.push(p);
        if (c.children.length === 0) leafStatePaths.push(p);
        else walkPaths(c, p);
      }
    };
    walkPaths(root, "");

    return {
      file: this.file,
      name,
      version,
      moduleDir,
      typesModule,
      hasInput,
      data,
      rootParallel,
      root,
      states: [...this.statesById.values()],
      statePaths,
      leafStatePaths,
      events,
      internalEvents,
      actions: this.actions,
      guards: this.guards,
      effects: this.effects,
      inputs: this.inputs,
      actors: [...this.actors].sort(),
    };
  }

  private collectState(
    rawId: string,
    spec: JsonStateNodeSpec,
    parentId: string | null,
  ): StateNode {
    const id = this.ident(rawId, "state id");
    if (this.statesById.has(id)) {
      this.fail(`duplicate state id "${id}"`);
    }
    this.parentOf.set(id, parentId);
    this.statesById.set(id, null as unknown as StateNode);

    const childrenEntries = Object.entries(spec.states ?? {});
    const children = childrenEntries.map(([cid, cspec]) =>
      this.collectState(cid, cspec, id),
    );

    const kind: StateNode["kind"] =
      spec.type === "parallel"
        ? "parallel"
        : spec.type === "final"
          ? "final"
          : "state";

    if (kind === "parallel" && spec.initial !== undefined) {
      this.fail(`parallel state "${id}" cannot have initial`);
    }
    if (kind === "final" && children.length > 0) {
      this.fail(`final state "${id}" cannot have child states`);
    }

    let initial: string | null = null;
    if (kind === "state" && children.length > 0) {
      initial = spec.initial ?? children[0]!.id;
    } else if (spec.initial !== undefined) {
      this.fail(`atomic state "${id}" has initial="${spec.initial}" but no child states`);
    }

    const invokes = this.compileInvokes(spec.invoke);
    const entry = this.compileExecList(spec.entry ?? [], { kind: "any" });
    const exit = this.compileExecList(spec.exit ?? [], { kind: "any" });
    const transitions = this.compileStateTransitions(
      id,
      spec.always,
      spec.on,
      spec.invoke,
      invokes,
    );

    const node: StateNode = {
      id,
      kind,
      initial,
      entry,
      exit,
      invokes,
      transitions,
      children,
      line: 1,
    };
    this.statesById.set(id, node);
    return node;
  }

  private compileInvokes(
    rawInvoke: JsonInvokeSpec | readonly JsonInvokeSpec[] | undefined,
  ): Invoke[] {
    if (!rawInvoke) return [];
    const list: readonly JsonInvokeSpec[] = Array.isArray(rawInvoke)
      ? rawInvoke
      : [rawInvoke];
    return list.map((inv) => {
      const id = this.ident(inv.id, "invoke.id");
      const src = this.ident(inv.src, "invoke.src");
      const input = inv.input ? this.ident(inv.input, "invoke.input") : null;
      this.actors.add(src);
      if (input) this.use(this.inputs, input, { kind: "any" });
      return { id, src, input, line: 1 };
    });
  }

  private compileStateTransitions(
    sourceId: string | null,
    alwaysSpec: JsonTransitionOrArray | undefined,
    onSpec: Readonly<Record<string, JsonTransitionOrArray>> | undefined,
    rawInvoke: JsonInvokeSpec | readonly JsonInvokeSpec[] | undefined,
    invokes: readonly Invoke[],
  ): Transition[] {
    const out: Transition[] = [];

    if (rawInvoke) {
      const invSpecs: readonly JsonInvokeSpec[] = Array.isArray(rawInvoke)
        ? rawInvoke
        : [rawInvoke];
      invSpecs.forEach((invSpec, idx) => {
        const compiledInv = invokes[idx]!;
        if (invSpec.onDone !== undefined) {
          out.push(
            ...this.normalizeTransitions(
              sourceId,
              {
                kind: "done",
                invokeId: compiledInv.id,
                src: compiledInv.src,
              },
              { kind: "done", src: compiledInv.src },
              invSpec.onDone,
            ),
          );
        }
        if (invSpec.onError !== undefined) {
          out.push(
            ...this.normalizeTransitions(
              sourceId,
              {
                kind: "error",
                invokeId: compiledInv.id,
                src: compiledInv.src,
              },
              { kind: "error", src: compiledInv.src },
              invSpec.onError,
            ),
          );
        }
      });
    }

    if (alwaysSpec !== undefined) {
      out.push(
        ...this.normalizeTransitions(
          sourceId,
          { kind: "eventless" },
          { kind: "any" },
          alwaysSpec,
        ),
      );
    }

    if (onSpec) {
      for (const [eventName, spec] of Object.entries(onSpec)) {
        const ev = this.ident(eventName, "event name");
        this.handledEvents.add(ev);
        out.push(
          ...this.normalizeTransitions(
            sourceId,
            { kind: "event", type: ev },
            { kind: "event", type: ev },
            spec,
          ),
        );
      }
    }

    return out;
  }

  private normalizeTransitions(
    sourceId: string | null,
    trigger: Trigger,
    usage: Usage,
    raw: JsonTransitionOrArray,
  ): Transition[] {
    const specs: readonly JsonTransitionSpec[] =
      typeof raw === "string"
        ? [{ target: raw }]
        : Array.isArray(raw)
          ? raw
          : [raw];

    return specs.map((spec) => {
      const target = spec.target !== undefined ? spec.target.replace(/^#/, "") : null;
      if (target !== null && !IDENT.test(target)) {
        this.fail(`transition target "${target}" must be a single state id`);
      }
      const cond = spec.guard ? this.cond(spec.guard, usage) : null;
      const type = spec.type ?? "external";
      const reenter =
        type === "external" &&
        target !== null &&
        sourceId !== null &&
        this.isRelated(sourceId, target);

      const body: Exec[] = [];
      for (const act of spec.actions ?? []) {
        const name = this.ident(act, "action");
        this.use(this.actions, name, usage);
        body.push({ kind: "action", name });
      }
      for (const eff of spec.effects ?? []) {
        const name = this.ident(eff, "effect");
        this.use(this.effects, name, usage);
        body.push({ kind: "effect", name });
      }
      if (spec.exec) {
        body.push(...this.compileExecList(spec.exec, usage));
      }

      return {
        trigger,
        cond,
        target,
        reenter,
        body,
        line: 1,
      };
    });
  }

  private compileExecList(
    steps: readonly JsonExecStep[],
    usage: Usage,
  ): Exec[] {
    return steps.map((step): Exec => {
      if ("action" in step) {
        const name = this.ident(step.action, "action");
        this.use(this.actions, name, usage);
        return { kind: "action", name };
      }
      if ("effect" in step) {
        const name = this.ident(step.effect, "effect");
        this.use(this.effects, name, usage);
        return { kind: "effect", name };
      }
      if ("raise" in step) {
        const event = this.ident(step.raise, "raise event");
        this.raisedEvents.add(event);
        return { kind: "raise", event };
      }
      if ("send" in step) {
        const event = this.ident(step.send, "send event");
        this.raisedEvents.add(event);
        let delayMs: number | null = null;
        if (step.delay !== undefined) {
          const m = DELAY.exec(step.delay);
          if (!m) {
            this.fail(
              `send delay="${step.delay}" must be <number>ms or <number>s`,
            );
          }
          delayMs = Number(m[1]) * (m[2] === "s" ? 1000 : 1);
        }
        const id = step.id !== undefined ? this.ident(step.id, "send.id") : null;
        if (id) this.sentIds.add(id);
        return { kind: "send", event, delayMs, id };
      }
      if ("cancel" in step) {
        const sendId = this.ident(step.cancel, "cancel id");
        this.cancelledIds.add(sendId);
        return { kind: "cancel", sendId };
      }
      if ("log" in step) {
        return { kind: "log", label: step.log };
      }
      if ("if" in step) {
        const cond = this.cond(step.if, usage);
        const thenBody = this.compileExecList(step.then, usage);
        const branches: { cond: Cond | null; body: Exec[] }[] = [
          { cond, body: thenBody },
        ];
        if (step.else && step.else.length > 0) {
          branches.push({
            cond: null,
            body: this.compileExecList(step.else, usage),
          });
        }
        return { kind: "if", branches };
      }
      return this.fail(`unsupported exec step: ${JSON.stringify(step)}`);
    });
  }

  private isRelated(a: string, b: string): boolean {
    return (
      a === b || this.isAncestor(a, b) || this.isAncestor(b, a)
    );
  }

  private isAncestor(anc: string, desc: string): boolean {
    let cur = this.parentOf.get(desc) ?? null;
    while (cur !== null) {
      if (cur === anc) return true;
      cur = this.parentOf.get(cur) ?? null;
    }
    return false;
  }

  private checkTargets(node: StateNode): void {
    if (
      node.initial !== null &&
      !node.children.some((c) => c.id === node.initial)
    ) {
      this.fail(
        `initial="${node.initial}" on "${node.id}" is not a direct child state`,
      );
    }
    for (const t of node.transitions) {
      if (t.target !== null && !this.statesById.has(t.target)) {
        this.fail(`transition target "${t.target}" does not exist`);
      }
    }
    node.children.forEach((c) => this.checkTargets(c));
  }
}

// ── 5. Direct Runtime XState v6 Machine Builder (Zero Codegen) ──────────────

export interface StatechartImplementation<
  TContext,
  TInput,
  TActors extends Record<string, any>,
  TActions extends Record<string, any>,
  TGuards extends Record<string, any>,
  TInputs extends Record<string, any>,
  TEffects extends Record<string, any>,
> {
  readonly context: TContext | ((input: TInput) => TContext);
  readonly actors: TActors;
  readonly actions: TActions;
  readonly guards: TGuards;
  readonly inputs: TInputs;
  readonly effects: TEffects;
}

/**
 * Builds an XState v6 + `@xstate/effect` machine directly at runtime from a
 * validated `StatechartSpec` and its typed implementation.
 *
 * Validates at construction time that every action, guard, input, actor, and
 * effect referenced in the JSON statechart is provided in `impl`.
 */
export function createStatechartMachine<
  TContext,
  TEvents extends { readonly [K in keyof TEvents]: { readonly type: string } },
  TInput = void,
  const A extends Record<string, any> = Record<string, never>,
  const X extends Record<string, any> = Record<string, never>,
  TActions extends Record<string, any> = Record<string, any>,
  TGuards extends Record<string, any> = Record<string, any>,
  TInputs extends Record<string, any> = Record<string, any>,
>(
  rawOrObject: string | JsonMachineDefinition,
  impl: StatechartImplementation<TContext, TInput, A, TActions, TGuards, TInputs, X>,
  file = "<statechart.machine.json>",
) {
  const m = compileJsonMachine(rawOrObject, file);

  // Verify every named logic hook in the JSON statechart exists in `impl`
  for (const act of m.actions.keys()) {
    if (typeof impl.actions[act] !== "function") {
      throw new StatechartError(file, 1, `Missing action implementation "${act}"`);
    }
  }
  for (const grd of m.guards.keys()) {
    if (typeof impl.guards[grd] !== "function") {
      throw new StatechartError(file, 1, `Missing guard implementation "${grd}"`);
    }
  }
  for (const inp of m.inputs.keys()) {
    if (typeof impl.inputs[inp] !== "function") {
      throw new StatechartError(file, 1, `Missing input mapper "${inp}"`);
    }
  }
  for (const actorName of m.actors) {
    if (!impl.actors[actorName]) {
      throw new StatechartError(file, 1, `Missing actor implementation "${actorName}"`);
    }
  }
  for (const eff of m.effects.keys()) {
    if (typeof impl.effects[eff] !== "function") {
      throw new StatechartError(file, 1, `Missing effect implementation "${eff}"`);
    }
  }

  const eventsSchema: Record<string, any> = {};
  for (const e of m.events) eventsSchema[e] = types();
  const internalEventsSchema: Record<string, any> = {};
  for (const e of m.internalEvents) internalEventsSchema[e] = types();

  const a: Record<string, any> = impl.actions;
  const g: Record<string, any> = impl.guards;
  const i: Record<string, any> = impl.inputs;

  const execBody = (body: readonly Exec[], s: Step): void => {
    for (const e of body) {
      switch (e.kind) {
        case "action":
          s.action(a[e.name]);
          break;
        case "effect":
          s.effect(e.name);
          break;
        case "raise":
          s.raise(e.event);
          break;
        case "send":
          s.raise(
            e.event,
            e.delayMs === null ? undefined : e.delayMs,
            e.id === null ? undefined : e.id,
          );
          break;
        case "cancel":
          s.cancel(e.sendId);
          break;
        case "log":
          s.log(e.label);
          break;
        case "if":
          for (const branch of e.branches) {
            if (branch.cond === null || s.guard(g[branch.cond.guard], branch.cond.negate)) {
              execBody(branch.body, s);
              break;
            }
          }
          break;
      }
    }
  };

  const makeBlock = (body: readonly Exec[]) => (args: any, enq: any) => {
    const s = new Step(args, enq);
    execBody(body, s);
    return s.done();
  };

  const makeHandler = (list: readonly Transition[]) => (args: any, enq: any) => {
    const s = new Step(args, enq);
    for (const t of list) {
      const target = t.target === null ? undefined : `#${t.target}`;
      if (t.cond) {
        if (s.guard(g[t.cond.guard], t.cond.negate)) {
          execBody(t.body, s);
          return s.transition(target, t.reenter || undefined);
        }
      } else {
        execBody(t.body, s);
        return s.transition(target, t.reenter || undefined);
      }
    }
    return undefined;
  };

  const buildStateNode = (node: StateNode): Record<string, any> => {
    const out: Record<string, any> = {};
    if (node.kind !== "root") out.id = node.id;
    if (node.kind === "parallel") out.type = "parallel";
    if (node.kind === "final") out.type = "final";
    if (node.initial) out.initial = node.initial;
    if (node.entry.length > 0) out.entry = makeBlock(node.entry);
    if (node.exit.length > 0) out.exit = makeBlock(node.exit);

    const groups = new Map<string, { trigger: Trigger; list: Transition[] }>();
    for (const t of node.transitions) {
      const key =
        t.trigger.kind === "event"
          ? `e:${t.trigger.type}`
          : t.trigger.kind === "eventless"
            ? "always"
            : `${t.trigger.kind}:${t.trigger.invokeId}`;
      const grp = groups.get(key) ?? { trigger: t.trigger, list: [] };
      grp.list.push(t);
      groups.set(key, grp);
    }

    if (node.invokes.length > 0) {
      out.invoke = node.invokes.map((inv) => {
        const invConfig: Record<string, any> = {
          id: inv.id,
          src: inv.src,
        };
        if (inv.input) {
          const inputFn = i[inv.input];
          invConfig.input = (args: any) =>
            inputFn({ context: args.context, event: args.event });
        }
        const onDone = groups.get(`done:${inv.id}`)?.list;
        const onError = groups.get(`error:${inv.id}`)?.list;
        if (onDone) invConfig.onDone = makeHandler(onDone);
        if (onError) invConfig.onError = makeHandler(onError);
        return invConfig;
      });
    }

    const always = groups.get("always");
    if (always) out.always = makeHandler(always.list);

    const eventGroups = [...groups.values()].filter(
      (grp) => grp.trigger.kind === "event",
    );
    if (eventGroups.length > 0) {
      const onMap: Record<string, any> = {};
      for (const grp of eventGroups) {
        const evType = (grp.trigger as { type: string }).type;
        onMap[evType] = makeHandler(grp.list);
      }
      out.on = onMap;
    }

    if (node.children.length > 0) {
      const statesMap: Record<string, any> = {};
      for (const c of node.children) {
        statesMap[c.id] = buildStateNode(c);
      }
      out.states = statesMap;
    }

    return out;
  };

  return setupEffect({
    schemas: {
      context: types<TContext>(),
      ...(m.hasInput ? { input: types<TInput>() } : {}),
      events: eventsSchema as {
        [K in keyof TEvents]: ReturnType<typeof types<Omit<TEvents[K], "type">>>;
      },
      internalEvents: internalEventsSchema,
    },
    actors: impl.actors,
    actions: impl.effects,
  }).createMachine({
    id: m.name,
    version: m.version,
    context: m.hasInput
      ? ({ input }: { input: TInput }) =>
          (impl.context as (input: TInput) => TContext)(input)
      : (impl.context as TContext),
    ...(m.rootParallel ? { type: "parallel" } : {}),
    ...buildStateNode(m.root),
  } as any);
}
