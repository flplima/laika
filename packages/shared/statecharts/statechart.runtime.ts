/**
 * Runtime support for statechart transition handlers (the `*MachineSpec` objects
 * in each `<domain>.machine.ts`).
 *
 * Statechart executable content (`actions`, `effects`, `raise`, `send`, `cancel`,
 * `log`, `if`) runs imperatively in array order: each action sees the context
 * produced by the previous one, and an `effect` placed after an `action`
 * receives the context that action produced.
 *
 * `Step` threads a mutable `context` through the imperative array and merges the
 * patches into the single `context` returned to XState v6.
 */

type Patch = Record<string, unknown> | void | undefined;
type Fn = (args: { context: any; event: any }) => any;

interface TransitionArgs {
  readonly context: any;
  readonly event: any;
  readonly actions: Record<string, unknown>;
}

interface Enqueue {
  (fn: unknown, ...args: unknown[]): void;
  raise(event: { type: string }, options?: { delay?: number; id?: string }): void;
  cancel(id: string): void;
  log(...args: unknown[]): void;
}

export class Step {
  context: any;
  private patch: Record<string, unknown> | undefined;

  constructor(
    private readonly args: TransitionArgs,
    private readonly enq: Enqueue,
  ) {
    this.context = args.context;
  }

  guard(fn: Fn, negate: boolean): boolean {
    const result = Boolean(fn({ context: this.context, event: this.args.event }));
    return negate ? !result : result;
  }

  action(fn: Fn): void {
    const patch: Patch = fn({ context: this.context, event: this.args.event });
    if (!patch) return;
    this.context = { ...this.context, ...patch };
    this.patch = { ...this.patch, ...patch };
  }

  /** Effects are registered as named setupEffect actions; enqueue by name. */
  effect(name: string): void {
    // Not `{ ...this.args, context }`: a spread reads xstate's lazy `self`
    // getter, which builds a system on top of the previous step's, so every
    // event got slower than the last (a 2,000-message replay took 24 s).
    const args = Object.create(this.args, {
      context: { value: this.context, enumerable: true },
    }) as typeof this.args;
    this.enq(this.args.actions[name], args);
  }

  raise(type: string, delay?: number, id?: string): void {
    this.enq.raise(
      { type },
      delay === undefined && id === undefined ? undefined : { delay, id },
    );
  }

  cancel(id: string): void {
    this.enq.cancel(id);
  }

  log(label: string): void {
    this.enq.log(label);
  }

  /**
   * Finish a matched transition. Always returns an object so XState v6 knows
   * the transition matched (returning `undefined` means "did not match, try
   * ancestor states").
   */
  transition(target?: string, reenter?: boolean): any {
    return {
      ...(target === undefined ? {} : { target }),
      ...(reenter ? { reenter: true } : {}),
      ...(this.patch ? { context: this.patch } : {}),
    };
  }

  /** Entry/exit blocks can only change context. */
  done(): any {
    return this.patch ? { context: this.patch } : undefined;
  }
}
