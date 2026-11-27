/**
 * Recording and replaying state machine transitions.
 *
 * Every statechart machine (each `<domain>.machine.ts` spec, server and both
 * clients) can have its transitions recorded, shipped to the traces table, and
 * replayed later against the current machine to see whether it still takes the
 * same path.
 *
 * Records are STRUCTURAL, not verbatim (see `structural`): event types, ids,
 * flags, numbers and short identifier-like strings are kept; free text becomes
 * `[text:N]`; anything secret becomes `[secret]`.
 */
import {
  initialTransition,
  transition,
  type AnyStateMachine,
  type InspectionEvent,
  type StateValue,
} from "xstate";

export interface TransitionRecord {
  /** Machine id (`app`, `conversationGate`). */
  readonly machine: string;
  /** Hash of the spec the running machine was built from. */
  readonly version: string;
  /** One actor's lifetime. Records replay in `seq` order within a session. */
  readonly session: string;
  readonly seq: number;
  /** Epoch ms when the transition happened. */
  readonly at: number;
  /** `start` carries the input the actor was created with; `event` an event. */
  readonly kind: "start" | "event";
  readonly event?: unknown;
  readonly input?: unknown;
  /** The state value before (null on `start`) and after. */
  readonly from: StateValue | null;
  readonly to: StateValue;
}

// ── Structural projection ───────────────────────────────────────────────────

/** Ids, types, enum values, labels without spaces: safe and replay-relevant. */
const IDENTIFIER_LIKE = /^[\w.:#@/+-]{1,64}$/;
/** Keys whose value is never recorded, whatever it looks like. */
const SECRET_KEY =
  /(secret|password|passwd|token|api_?key)$|^(authorization|cookie|code|otp|pin)$/i;
/** Keys that always hold prose, even when it happens to be one word. */
const TEXT_KEY =
  /^(content|text|body|title|description|summary|message|thinking|label)$/i;
const MAX_DEPTH = 8;
const MAX_ITEMS = 50;

/**
 * A copy of `value` with every piece of free text replaced by its length and
 * every secret dropped. Deterministic, synchronous, and total.
 */
export function structural(
  value: unknown,
  depth = 0,
  key = "",
  secretScope = false,
): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (secretScope && (key === "content" || key === "text")) return "[secret]";
  if (
    key &&
    typeof key === "string" &&
    SECRET_KEY.test(key) &&
    typeof value !== "boolean"
  ) {
    return "[secret]";
  }
  switch (typeof value) {
    case "boolean":
      return value;
    case "number":
      return Number.isFinite(value) ? value : String(value);
    case "bigint":
      return value.toString();
    case "string":
      if (TEXT_KEY.test(key)) return `[text:${value.length}]`;
      return IDENTIFIER_LIKE.test(value) ? value : `[text:${value.length}]`;
    case "function":
    case "symbol":
      return undefined;
  }
  if (depth >= MAX_DEPTH) return "[deep]";
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    const items = value
      .slice(0, MAX_ITEMS)
      .map((v) => structural(v, depth + 1, "", secretScope));
    if (value.length > MAX_ITEMS) {
      items.push(`[+${value.length - MAX_ITEMS} more]`);
    }
    return items;
  }
  const obj = value as Record<string, unknown>;
  const secret = secretScope || obj.secret === true || obj.type === "secret";
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    const projected = structural(v, depth + 1, k, secret);
    if (projected !== undefined) out[k] = projected;
  }
  return out;
}

// ── Recording ───────────────────────────────────────────────────────────────

/** What recording needs from an actor: XState's inspection API. */
export interface InspectableActor {
  readonly sessionId?: string;
  getSnapshot(): { value: StateValue };
  inspect(observer: (event: InspectionEvent) => void): { unsubscribe(): void };
}

export interface RecordOptions {
  readonly machine: string;
  readonly version: string;
  /** Defaults to the actor's sessionId. */
  readonly session?: string;
  /** The input the actor was created with, recorded on the `start` record. */
  readonly input?: unknown;
  readonly onRecord: (record: TransitionRecord) => void;
  /** Clock override for tests. */
  readonly now?: () => number;
}

/**
 * Record every transition of `actor`'s own machine (not its children's) from
 * now on, starting with a `start` record of its current state. Returns a
 * function that stops recording.
 */
export function recordTransitions(
  actor: InspectableActor,
  options: RecordOptions,
): () => void {
  const now = options.now ?? Date.now;
  const session = options.session ?? actor.sessionId ?? `session-${now()}`;
  let seq = 0;
  let current: StateValue = actor.getSnapshot().value;
  const emit = (record: TransitionRecord) => {
    try {
      options.onRecord(record);
    } catch {
      /* dropped */
    }
  };
  const base = { machine: options.machine, version: options.version, session };

  emit({
    ...base,
    seq: seq++,
    at: now(),
    kind: "start",
    input: structural(options.input),
    from: null,
    to: current,
  });

  const subscription = actor.inspect((event) => {
    if (event.type !== "@xstate.transition") return;
    if (actor.sessionId && event.actorRef?.sessionId !== actor.sessionId) {
      return;
    }
    const snapshot = event.snapshot as { value?: StateValue } | undefined;
    const ev = event.event as { type?: string } | undefined;
    if (!snapshot || snapshot.value === undefined || !ev?.type) return;
    if (ev.type === "xstate.init" || ev.type === "@xstate.init") return;
    const from = current;
    current = snapshot.value;
    emit({
      ...base,
      seq: seq++,
      at: now(),
      kind: "event",
      event: structural(ev),
      from,
      to: current,
    });
  });
  return () => subscription.unsubscribe();
}

// ── Replay ──────────────────────────────────────────────────────────────────

export interface ReplayStep {
  readonly seq: number;
  readonly event: string;
  readonly expected: StateValue;
  readonly actual: StateValue;
  readonly ok: boolean;
}

export interface ReplayResult {
  readonly ok: boolean;
  /** Recording made with a different machine definition than the one replayed. */
  readonly versionMismatch: { recorded: string; current: string } | null;
  readonly steps: readonly ReplayStep[];
  /** The first step whose state differs, if any. */
  readonly divergence: ReplayStep | null;
}

const sameValue = (a: StateValue, b: StateValue): boolean =>
  JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));

function sortKeys(v: unknown): unknown {
  if (v === null || typeof v !== "object") return v;
  return Object.fromEntries(
    Object.keys(v as object)
      .sort()
      .map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]),
  );
}

function rebind(
  snapshot: { children?: Record<string, unknown> },
  event: unknown,
): unknown {
  const e = event as { type?: string; actorId?: string; sessionId?: string };
  if (!e?.type?.startsWith("xstate.") || !e.actorId || !("sessionId" in e)) {
    return event;
  }
  const child = snapshot.children?.[e.actorId] as
    | { sessionId?: string }
    | undefined;
  const { sessionId: _recorded, ...rest } = e;
  return child?.sessionId ? { ...rest, sessionId: child.sessionId } : rest;
}

export function replay(
  machine: AnyStateMachine,
  records: readonly TransitionRecord[],
  currentVersion?: string,
): ReplayResult {
  const sorted = [...records].sort((a, b) => a.seq - b.seq);
  const start = sorted.find((r) => r.kind === "start");
  if (!start) throw new Error("replay: the recording has no start record");
  const versionMismatch =
    currentVersion && start.version !== currentVersion
      ? { recorded: start.version, current: currentVersion }
      : null;

  const steps: ReplayStep[] = [];
  let [snapshot] = initialTransition(machine, start.input as never);
  const first: ReplayStep = {
    seq: start.seq,
    event: "(start)",
    expected: start.to,
    actual: snapshot.value,
    ok: sameValue(start.to, snapshot.value),
  };
  steps.push(first);
  if (!first.ok) {
    return { ok: false, versionMismatch, steps, divergence: first };
  }

  for (const record of sorted) {
    if (record.kind !== "event") continue;
    [snapshot] = transition(
      machine,
      snapshot,
      rebind(snapshot, record.event) as never,
    );
    const step: ReplayStep = {
      seq: record.seq,
      event: (record.event as { type?: string } | undefined)?.type ?? "?",
      expected: record.to,
      actual: snapshot.value,
      ok: sameValue(record.to, snapshot.value),
    };
    steps.push(step);
    if (!step.ok) {
      return { ok: false, versionMismatch, steps, divergence: step };
    }
  }
  return { ok: true, versionMismatch, steps, divergence: null };
}
