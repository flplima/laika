/**
 * Threads that run long: a message sent mid-run reaches the next step,
 * background jobs (start_job / wait_for_job) run real scripts with no slot
 * and no model turn while waited for, a finished thread offers next steps
 * whose tap resumes it, and the limits (work time, running slots) ask
 * instead of dying. Across a restart and across two servers.
 */
import { Effect, Layer, ManagedRuntime } from "effect";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  MessageActionSelectedEvent,
  MessageCreatedEvent,
  ThreadCompletedEvent,
  ThreadInputRequestedEvent,
  ThreadJobFinishedEvent,
  ThreadJobAwaitedEvent,
  ThreadJobProgressEvent,
  ThreadJobStartedEvent,
  ThreadMessageSentEvent,
  ThreadResumedEvent,
  type MessageCreatedData,
  type ThreadCompletedData,
  type ThreadInputRequestedData,
  type ThreadJobAwaitedData,
  type ThreadJobFinishedData,
  type ThreadJobProgressData,
  type ThreadJobStartedData,
  type ThreadMessageSentData,
  type ThreadResumedData,
} from "@laika/shared/events";
import { uuidv7 } from "@laika/shared/uuid-v7";
import { Agent, type AgentResult, type AgentRunOptions, type AgentStep } from "../core/agent.service";
import { isEndRun, runToolCall } from "../core/agent.tool";
import { Assets } from "../core/assets.service";
import { LanguageModel } from "../core/language-model.service";
import { Mcp } from "../core/mcp.service";
import { EventLog } from "../events/events.log";
import { Events, type ServerEvent } from "../events/events.service";
import { ActionsLive } from "../actions/actions.service";
import type { SkillDoc } from "../plugins/plugin-docs";
import { nextStepsMessage } from "../plugins/plugins.dispatcher";
import { SkillRegistry } from "../plugins/plugins.registry";
import { TestConfigLayer } from "../tests/test-runtime";
import { tmpDir } from "../tests/state-harness";
import { ThreadsHandle } from "./threads.handle";
import {
  MID_RUN_HEADER,
  Threads,
  tokenLimitQuestion,
  workLimitQuestion,
} from "./threads.service";
import { makeThreadTools } from "./threads.tools";
import type { AgentTool } from "../core/agent.tool";

// ── A skill with real scripts, in a temp dir ───────────────────────────────
const SCRIPTS: Record<string, string> = {
  // Prints a few lines, leaves a file, exits 0.
  "work.sh": `#!/bin/sh
echo "starting"
echo "half way"
echo "result" > "$JOB_OUTPUT_DIR/out.txt"
echo "all done: $1"
`,
  // A line every 50 ms for about 1.2 s.
  "chatty.sh": `#!/bin/sh
i=0
while [ $i -lt 24 ]; do
  i=$((i+1))
  echo "line $i"
  sleep 0.05
done
`,
  // Says its pid and sleeps long: killed by a cancel, a restart or the limit.
  "long.sh": `#!/bin/sh
echo $$ > "$JOB_OUTPUT_DIR/pid"
echo "waiting"
exec sleep 30
`,
};

const makeSkill = (root: string): SkillDoc => {
  const dir = path.join(root, "skill-tools");
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: tools\ndescription: Test scripts\n---\nRun them.\n");
  for (const [name, body] of Object.entries(SCRIPTS)) {
    const file = path.join(dir, "scripts", name);
    fs.writeFileSync(file, body);
    fs.chmodSync(file, 0o755);
  }
  return {
    name: "tools",
    description: "Test scripts",
    dir,
    scripts: Object.keys(SCRIPTS),
    available: true,
    requires: [],
    hasCode: false,
  };
};

const registryOf = (docs: ReadonlyArray<SkillDoc>) =>
  Layer.succeed(SkillRegistry)({
    docs,
    rankDocs: () => Effect.succeed([]),
    searchDocs: () => () => Promise.resolve([]),
    pluginTools: [],
    registeredTools: [],
    buildBaseContext: () => ({}),
  } as unknown as typeof SkillRegistry.Service);

// ── A scripted agent ───────────────────────────────────────────────────────
type Step = (opts: AgentRunOptions) => Effect.Effect<AgentResult>;

/**
 * One round of tool calls, in order; `calls` may read what the earlier
 * calls of the round returned. Ends the run when a call says so.
 */
const round =
  (calls: (out: unknown[]) => Array<[string, unknown] | null>, after = ""): Step =>
  (opts) =>
    Effect.gen(function* () {
      const outs: unknown[] = [];
      const records: NonNullable<AgentStep["toolCalls"]>[number][] = [];
      let ends = false;
      for (let i = 0; ; i++) {
        const next = calls(outs)[i];
        if (next === undefined) break;
        if (next === null) continue;
        const [name, args] = next;
        const out = yield* runToolCall((n) => opts.tools.find((t) => t.name === n), name, args);
        const value = out.ok ? (isEndRun(out.output) ? out.output.result : out.output) : { error: out.message };
        if (out.ok && isEndRun(out.output)) ends = true;
        outs.push(value);
        records.push(out.ok ? { name, args, result: value } : { name, args, error: out.message });
      }
      const step = { index: 0, ...(after ? { assistantText: after } : {}), toolCalls: records };
      if (opts.onStep) yield* opts.onStep(step);
      return {
        answer: after,
        steps: [step],
        stopReason: ends ? ("needs_input" as const) : ("completed" as const),
      };
    });

const finish =
  (answer: string): Step =>
  (opts) =>
    Effect.gen(function* () {
      const step = { index: 0, assistantText: answer, final: answer };
      if (opts.onStep) yield* opts.onStep(step);
      return { answer, steps: [step], stopReason: "completed" as const };
    });

/** Load the skill, start `script` as a job, and (by default) wait for it. */
const startJob = (script: string, args: string[] = [], wait = true): Step =>
  round((out) => [
    ["load_skill", { name: "tools" }],
    ["start_job", { kind: "script", skill: "tools", script, args, title: `run ${script}` }],
    wait
      ? ["wait_for_job", { jobId: (out[1] as { jobId?: string } | undefined)?.jobId ?? "", handoff: "I wait for the job." }]
      : null,
  ]);

const scripted = (steps: ReadonlyArray<Step>) => {
  const calls: AgentRunOptions[] = [];
  const layer = Layer.succeed(Agent)({
    run: (opts: AgentRunOptions) => {
      const n = calls.length;
      calls.push(opts);
      return (steps[n] ?? finish(`answer ${n}`))(opts);
    },
    description: "scripted",
  } as unknown as typeof Agent.Service);
  return { calls, layer };
};

// ── The runtime ────────────────────────────────────────────────────────────
type Rt = ManagedRuntime.ManagedRuntime<Threads | Events | EventLog, unknown>;

let dir: string;
let skill: SkillDoc;
const runtimes: Rt[] = [];

const start = (agent: Layer.Layer<Agent>, env: Record<string, string> = {}): Rt => {
  const config = TestConfigLayer({
    EVENTS_DB_PATH: path.join(dir, "events.sqlite"),
    SKILLS_DB_PATH: path.join(dir, "skills.sqlite"),
    MEMORY_DB_PATH: path.join(dir, "memory.sqlite"),
    THREAD_JOBS_DIR: path.join(dir, "jobs"),
    THREAD_JOB_PROGRESS_MS: "200",
    AI_PROVIDER: "fake",
    FAKE_AI_RESPONSE: "x",
    LAIKA_NODE: "node-a",
    LAIKA_PEERS: "",
    ...env,
  });
  const base = Layer.mergeAll(
    agent,
    registryOf([skill]),
    ThreadsHandle.Default,
    Assets.Default,
    Layer.succeed(Mcp)({} as unknown as typeof Mcp.Service),
  ).pipe(Layer.provideMerge(LanguageModel.Default));
  const layer = Threads.Default.pipe(
    Layer.provideMerge(ActionsLive),
    Layer.provideMerge(base),
    Layer.provideMerge(Events.Default),
    Layer.provideMerge(EventLog.Default),
    Layer.provideMerge(config),
  );
  const rt = ManagedRuntime.make(layer) as unknown as Rt;
  runtimes.push(rt);
  return rt;
};
const stop = async (rt: Rt) => {
  runtimes.splice(runtimes.indexOf(rt), 1);
  await rt.dispose();
};

const run = <A>(rt: Rt, effect: Effect.Effect<A, unknown, Threads | Events | EventLog>) =>
  rt.runPromise(effect as Effect.Effect<A, unknown, never>);
const threadsOf = (rt: Rt) => run(rt, Threads.use(Effect.succeed));
const all = (rt: Rt) =>
  run(rt, Effect.flatMap(EventLog.use(Effect.succeed), (log) => Effect.orDie(log.all())));
const ofType = <D>(events: ReadonlyArray<ServerEvent>, type: string, threadId?: string) =>
  events.filter(
    (e) =>
      e.type === type &&
      (threadId === undefined || (e.data as { threadId?: string }).threadId === threadId),
  ) as Array<ServerEvent<D>>;

const until = async (cond: () => boolean | Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};
const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms));

const stateOf = async (rt: Rt, threadId: string) => (await threadsOf(rt)).get(threadId)?.state;
const spawn = async (rt: Rt, title = "Build the site") => {
  const t = await threadsOf(rt);
  const { threadId } = await rt.runPromise(t.spawn({ title, goal: `${title}, please` }));
  return threadId;
};

/** What ingest does with a client's POST: store it as `source: "client"`, publish it. */
const clientPost = (rt: Rt, type: string, data: unknown) =>
  run(
    rt,
    Effect.gen(function* () {
      const log = yield* EventLog;
      const events = yield* Events;
      const event = {
        id: uuidv7(),
        type,
        causationId: null,
        timestamp: Date.now(),
        source: "client" as const,
        data,
      };
      const { seq, origin } = yield* Effect.orDie(log.append(event));
      yield* events.publish({ ...event, seq, origin });
      return event.id;
    }),
  );

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

beforeEach(() => {
  dir = tmpDir("threads-long");
  skill = makeSkill(dir);
});
afterEach(async () => {
  for (const rt of runtimes.splice(0)) await rt.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── 1. Messages mid-run ────────────────────────────────────────────────────
describe("a message sent while a thread runs", () => {
  it("reaches the next step, once, and a message after the last step starts a new run", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const seen: string[] = [];
    const midRun: Step = (opts) =>
      Effect.gen(function* () {
        const first = { index: 0, toolCalls: [{ name: "list_followups", args: {}, result: [] }] };
        if (opts.onStep) yield* opts.onStep(first);
        yield* Effect.promise(() => gate);
        seen.push(...(yield* opts.moreInput!()));
        // Asked again: nothing new.
        seen.push(...(yield* opts.moreInput!()));
        const last = { index: 1, assistantText: "built, tests too", final: "built, tests too" };
        if (opts.onStep) yield* opts.onStep(last);
        return { answer: "built, tests too", steps: [first, last], stopReason: "completed" as const };
      });
    const agent = scripted([midRun, finish("and the lint")]);
    const rt = start(agent.layer);
    const threadId = await spawn(rt);
    await until(() => agent.calls.length === 1);
    const t = await threadsOf(rt);
    const { messageId } = await rt.runPromise(t.send(threadId, "run the tests too"));
    expect((await threadsOf(rt)).get(threadId)?.queued).toHaveLength(1);
    open();
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    await settle();

    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(`${MID_RUN_HEADER}\nrun the tests too`);
    let events = await all(rt);
    const resumes = ofType<ThreadResumedData>(events, ThreadResumedEvent.type, threadId);
    expect(resumes.map((r) => r.data)).toEqual([
      { threadId, run: 1, messageIds: [messageId], continued: true, reportsToMain: true },
    ]);
    // The run went on as run 1: its end says so, and it still reports to main.
    const ends = ofType<ThreadCompletedData>(events, ThreadCompletedEvent.type, threadId);
    expect(ends.map((e) => e.data.run)).toEqual([1]);
    const view = (await threadsOf(rt)).get(threadId)!;
    expect(view).toMatchObject({ run: 1, queued: [], mainRuns: [0, 1] });
    // Not delivered again when the run ended.
    expect(agent.calls).toHaveLength(1);

    // After the last step: a new run, as before, reading the earlier one.
    await rt.runPromise(t.send(threadId, "now the lint"));
    await until(() => agent.calls.length === 2);
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    events = await all(rt);
    const later = ofType<ThreadResumedData>(events, ThreadResumedEvent.type, threadId);
    expect(later[1]!.data.run).toBe(2);
    expect(later[1]!.data.continued).toBeUndefined();
    expect(agent.calls[1]!.goal).toContain("now the lint");
    expect(JSON.stringify(agent.calls[1]!.history)).toContain("run the tests too");
  });
});

// ── 2, 3. Background jobs ──────────────────────────────────────────────────
const jobsOf = (events: ReadonlyArray<ServerEvent>, threadId: string) => ({
  started: ofType<ThreadJobStartedData>(events, ThreadJobStartedEvent.type, threadId),
  progress: ofType<ThreadJobProgressData>(events, ThreadJobProgressEvent.type, threadId),
  finished: ofType<ThreadJobFinishedData>(events, ThreadJobFinishedEvent.type, threadId),
  results: ofType<ThreadMessageSentData>(events, ThreadMessageSentEvent.type, threadId).filter(
    (m) => m.data.jobId,
  ),
});

describe("a background job", () => {
  it("starts, is waited for with no slot, and its result resumes the thread", async () => {
    const agent = scripted([startJob("work.sh", ["a b; rm -rf /"]), finish("deployed")]);
    const rt = start(agent.layer, { THREADS_MAX: "1" });
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "completed", 8000);
    const events = await all(rt);
    const { started, finished, results } = jobsOf(events, threadId);
    expect(started).toHaveLength(1);
    const job = started[0]!;
    expect(job.data).toMatchObject({
      threadId,
      run: 0,
      kind: "script",
      skill: "tools",
      script: "work.sh",
      // One argv entry, never a shell line.
      args: ["a b; rm -rf /"],
      title: "run work.sh",
      timeoutMs: 2 * 3_600_000,
    });
    expect(job.data.outputPath.startsWith(path.join(dir, "jobs"))).toBe(true);
    expect(fs.readFileSync(job.data.outputPath, "utf8")).toContain("all done: a b; rm -rf /");
    expect(finished[0]!.data).toMatchObject({ jobId: job.id, outcome: "ok", exitCode: 0 });
    expect(finished[0]!.data.files).toEqual([path.join(job.data.filesDir, "out.txt")]);
    // The run ended waiting (no terminal event for run 0), and the result resumed it.
    expect(ofType(events, ThreadCompletedEvent.type, threadId).map((e) => (e.data as ThreadCompletedData).run)).toEqual([1]);
    const resume = ofType<ThreadResumedData>(events, ThreadResumedEvent.type, threadId);
    expect(resume).toHaveLength(1);
    expect(resume[0]!.data).toMatchObject({ run: 1, messageIds: [results[0]!.id], reportsToMain: true });
    expect(typeof resume[0]!.data.answers).toBe("string");
    const goal = agent.calls[1]!.goal;
    expect(goal).toContain("[A background job of yours ended]");
    expect(goal).toContain("it finished (exit code 0)");
    expect(goal).toContain("out.txt");
    expect(goal).toContain("all done: a b; rm -rf /");
    expect(agent.calls[1]!.system).toContain("Your last run stopped to wait");
    // Only two model runs: none spent on the wait.
    expect(agent.calls).toHaveLength(2);
  });

  it("logs progress at most once per interval and shows it as the thread's activity", async () => {
    const agent = scripted([startJob("chatty.sh")]);
    const rt = start(agent.layer);
    const threadId = await spawn(rt);
    let seenProgress = "";
    await until(async () => {
      const v = (await threadsOf(rt)).get(threadId);
      if (v?.lastProgress?.startsWith("line ")) seenProgress = v.lastProgress;
      return (await stateOf(rt, threadId)) === "completed";
    }, 8000);
    const { progress, finished } = jobsOf(await all(rt), threadId);
    // A line every 50 ms for at least 1.2 s: some events, never two within 200 ms.
    const ran = finished[0]!.data.durationMs;
    expect(progress.length).toBeGreaterThanOrEqual(2);
    expect(progress.length).toBeLessThanOrEqual(Math.ceil(ran / 200) + 1);
    for (let i = 1; i < progress.length; i++) {
      expect(progress[i]!.timestamp - progress[i - 1]!.timestamp).toBeGreaterThanOrEqual(150);
    }
    expect(progress.every((p) => /^line \d+$/.test(p.data.line))).toBe(true);
    expect(seenProgress).toMatch(/^line \d+$/);
  });

  it("its wait tells the apps the job's title and last line, and no path", async () => {
    // The job prints before the wait is logged: the wait carries that line.
    const late: Step = (opts) =>
      Effect.gen(function* () {
        const r = yield* round(() => [
          ["load_skill", { name: "tools" }],
          ["start_job", { kind: "script", skill: "tools", script: "long.sh", args: [], title: "Wait a while" }],
        ])(opts);
        const jobId = ((r.steps[0]!.toolCalls ?? [])[1]!.result as { jobId: string }).jobId;
        // Until the job's line is in a progress event.
        yield* Effect.promise(() =>
          until(async () =>
            (await all(rt)).some((e) => e.type === ThreadJobProgressEvent.type),
          ),
        );
        return yield* round(() => [["wait_for_job", { jobId, handoff: "I wait." }]])(opts);
      });
    const agent = scripted([late]);
    const rt = start(agent.layer);
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "needs_input", 8000);
    const events = await all(rt);
    const waits = ofType<ThreadJobAwaitedData>(events, ThreadJobAwaitedEvent.type, threadId);
    expect(waits).toHaveLength(1);
    expect(waits[0]!.data).toMatchObject({ title: "Wait a while", line: "waiting", handoff: "I wait." });
    // What reaches the apps holds no path of the server's.
    const shown = events.filter(
      (e) => e.type === ThreadJobAwaitedEvent.type || e.type === ThreadJobProgressEvent.type,
    );
    expect(JSON.stringify(shown)).not.toContain(dir);
    const progress = ofType<ThreadJobProgressData>(events, ThreadJobProgressEvent.type, threadId);
    expect(progress.every((p) => p.data.line.length <= 200)).toBe(true);
    await (await threadsOf(rt)).cancel(threadId).pipe(rt.runPromise);
  });

  it("is killed when its thread is cancelled, and the thread is not told", async () => {
    const agent = scripted([startJob("long.sh")]);
    const rt = start(agent.layer);
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "needs_input");
    const job = jobsOf(await all(rt), threadId).started[0]!;
    const pidFile = path.join(job.data.filesDir, "pid");
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim() !== "");
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(alive(pid)).toBe(true);
    const t = await threadsOf(rt);
    await rt.runPromise(t.cancel(threadId));
    await until(() => !alive(pid));
    await until(async () => jobsOf(await all(rt), threadId).finished.length === 1);
    await settle();
    const { finished, results } = jobsOf(await all(rt), threadId);
    expect(finished[0]!.data.outcome).toBe("cancelled");
    expect(results).toHaveLength(0);
    expect(await stateOf(rt, threadId)).toBe("cancelled");
    expect(agent.calls).toHaveLength(1);
  });

  it("cut off by a restart ends unknown, and its thread is told, not retried", async () => {
    const first = scripted([startJob("long.sh")]);
    let rt = start(first.layer);
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "needs_input");
    const job = jobsOf(await all(rt), threadId).started[0]!;
    const pidFile = path.join(job.data.filesDir, "pid");
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim() !== "");
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    await stop(rt);
    // The process does not outlive the server.
    await until(() => !alive(pid));
    const second = scripted([finish("I will check the output first")]);
    rt = start(second.layer);
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    const events = await all(rt);
    const { started, finished, results } = jobsOf(events, threadId);
    expect(started).toHaveLength(1);
    expect(finished.map((f) => f.data.outcome)).toEqual(["unknown"]);
    expect(finished[0]!.data.tail).toContain("waiting");
    expect(results).toHaveLength(1);
    expect(second.calls[0]!.goal).toContain("the server restarted while it ran");
    expect(second.calls[0]!.goal).toContain("It was not started again");
  });

  it("past its limit is killed and reported", async () => {
    const agent = scripted([startJob("long.sh"), finish("it hung")]);
    const rt = start(agent.layer, { THREAD_JOB_TIMEOUT_MS: "400" });
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "completed", 15000);
    const { started, finished } = jobsOf(await all(rt), threadId);
    const pid = Number(fs.readFileSync(path.join(started[0]!.data.filesDir, "pid"), "utf8").trim());
    expect(alive(pid)).toBe(false);
    expect(finished[0]!.data).toMatchObject({ outcome: "timeout" });
    expect(finished[0]!.data.exitCode).toBeUndefined();
    expect(finished[0]!.data.durationMs).toBeLessThan(10_000);
    expect(agent.calls[1]!.goal).toContain("ran past its limit");
    expect(agent.calls[1]!.goal).toContain("was killed");
  });

  it("refuses a skill not loaded in the run, and an unknown script", async () => {
    const agent = scripted([
      round(() => [
        ["start_job", { kind: "script", skill: "tools", script: "work.sh", title: "x" }],
        ["load_skill", { name: "tools" }],
        ["start_job", { kind: "script", skill: "tools", script: "../../etc/passwd", title: "x" }],
      ]),
    ]);
    const rt = start(agent.layer);
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    const step = (await all(rt)).find((e) => e.type === "ThreadStepEvent")!;
    const calls = (step.data as { toolCalls: Array<{ name: string; error?: string }> }).toolCalls;
    expect(calls[0]!.error).toContain("Load tools with load_skill first");
    expect(calls[2]!.error).toContain("is not a script of tools");
    expect(jobsOf(await all(rt), threadId).started).toHaveLength(0);
  });

  it("is its own server's: a peer's job is never finished here at boot", async () => {
    const rt = start(scripted([]).layer);
    const peerJob = {
      id: uuidv7(),
      type: ThreadJobStartedEvent.type,
      causationId: null,
      timestamp: Date.now(),
      source: "server" as const,
      origin: "node-b",
      data: {
        threadId: "thread-of-b",
        run: 0,
        kind: "script",
        skill: "tools",
        script: "long.sh",
        args: [],
        title: "b's job",
        outputPath: "/nowhere/output.log",
        filesDir: "/nowhere/files",
        timeoutMs: 1000,
      } satisfies ThreadJobStartedData,
    };
    await run(rt, Effect.flatMap(Events.use(Effect.succeed), (events) => Effect.orDie(events.absorb(peerJob))));
    await stop(rt);
    const again = start(scripted([]).layer);
    await settle(150);
    const events = await all(again);
    expect(events.filter((e) => e.type === ThreadJobFinishedEvent.type)).toHaveLength(0);
    expect((await threadsOf(again)).jobs()).toHaveLength(0);
  });
});

// ── 4. Next steps ──────────────────────────────────────────────────────────
describe("a finished thread offers next steps", () => {
  const offering = round(() => [["offer_next_steps", { steps: ["Compare prices", "Order it"] }]], "DS224+ wins.");

  /** Post the report card as the main turn does, and return its id. */
  const postCard = async (rt: Rt, threadId: string) => {
    const t = await threadsOf(rt);
    const view = t.get(threadId)!;
    const end = ofType<ThreadCompletedData>(await all(rt), ThreadCompletedEvent.type, threadId)[0]!;
    return run(
      rt,
      Effect.flatMap(Events.use(Effect.succeed), (events) =>
        Effect.map(
          events.emit({
            type: MessageCreatedEvent.type,
            data: nextStepsMessage("The DS224+ fits best.", {
              threadId,
              name: view.name,
              title: view.title,
              steps: end.data.nextSteps ?? [],
            }),
          }),
          (e) => e.id,
        ),
      ),
    );
  };

  it("carries them on its end, and a tap resumes the thread with that label, once", async () => {
    const agent = scripted([offering, finish("ordered")]);
    const rt = start(agent.layer);
    const threadId = await spawn(rt, "Pick a NAS");
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    const end = ofType<ThreadCompletedData>(await all(rt), ThreadCompletedEvent.type, threadId)[0]!;
    expect(end.data.nextSteps).toEqual(["Compare prices", "Order it"]);
    const cardId = await postCard(rt, threadId);
    await settle();
    await clientPost(rt, MessageActionSelectedEvent.type, { messageId: cardId, selected: "Order it", buttonId: "1" });
    await until(() => agent.calls.length === 2);
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    // A second tap, and the gate's own close at the deadline, do nothing.
    await clientPost(rt, MessageActionSelectedEvent.type, { messageId: cardId, selected: "Compare prices", buttonId: "0" });
    await settle();
    const events = await all(rt);
    const sent = ofType<ThreadMessageSentData>(events, ThreadMessageSentEvent.type, threadId);
    expect(sent.map((m) => m.data)).toEqual([
      { threadId, content: "Order it", from: "main", messageId: cardId },
    ]);
    const resumes = ofType<ThreadResumedData>(events, ThreadResumedEvent.type, threadId);
    expect(resumes).toHaveLength(1);
    expect(resumes[0]!.data).toMatchObject({ run: 1, reportsToMain: true });
    expect(agent.calls[1]!.goal).toContain("Order it");
    expect(agent.calls).toHaveLength(2);
  });

  it("a tap that came through a peer resumes it here", async () => {
    const agent = scripted([offering, finish("prices compared")]);
    const rt = start(agent.layer);
    const threadId = await spawn(rt, "Pick a NAS");
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    const cardId = await postCard(rt, threadId);
    await settle();
    await run(
      rt,
      Effect.flatMap(Events.use(Effect.succeed), (events) =>
        Effect.orDie(
          events.absorb({
            id: uuidv7(),
            type: MessageActionSelectedEvent.type,
            causationId: null,
            timestamp: Date.now(),
            source: "client",
            origin: "node-b",
            data: { messageId: cardId, selected: "Compare prices", buttonId: "0" },
          }),
        ),
      ),
    );
    await until(() => agent.calls.length === 2);
    expect(agent.calls[1]!.goal).toContain("Compare prices");
  });

  it("with none, the end carries none", async () => {
    const agent = scripted([finish("done")]);
    const rt = start(agent.layer);
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    const end = ofType<ThreadCompletedData>(await all(rt), ThreadCompletedEvent.type, threadId)[0]!;
    expect(end.data.nextSteps).toBeUndefined();
  });

  it("refuses more than 3, or long labels", async () => {
    const agent = scripted([
      round(() => [
        ["offer_next_steps", { steps: ["a", "b", "c", "d"] }],
        ["offer_next_steps", { steps: ["x".repeat(41)] }],
      ]),
    ]);
    const rt = start(agent.layer);
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    const step = (await all(rt)).find((e) => e.type === "ThreadStepEvent")!;
    const calls = (step.data as { toolCalls: Array<{ error?: string }> }).toolCalls;
    expect(calls[0]!.error).toContain("At most 3");
    expect(calls[1]!.error).toContain("at most 40 chars");
  });
});

// ── 5. Limits ──────────────────────────────────────────────────────────────
describe("the limits", () => {
  /** A run that uses up its time: it says how long it was given, and times out. */
  const timesOut =
    (given: number[]): Step =>
    (opts) =>
      Effect.sync(() => {
        given.push(opts.timeoutMs ?? -1);
        return { answer: "half the site is built", steps: [], stopReason: "timeout" as const };
      });

  const limitQuestion = async (rt: Rt, threadId: string) => {
    const events = await all(rt);
    const asks = ofType<ThreadInputRequestedData>(events, ThreadInputRequestedEvent.type, threadId);
    const ask = asks[asks.length - 1]!;
    const card = events.find((e) => e.id === ask.data.messageId) as ServerEvent<MessageCreatedData>;
    return { ask, card };
  };

  it("a run that hits its own cap below the limit just times out, as before", async () => {
    const given: number[] = [];
    const agent = scripted([timesOut(given)]);
    const rt = start(agent.layer, { THREAD_WORK_LIMIT_MS: String(3 * 3_600_000) });
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    expect(given[0]).toBe(15 * 60_000);
    expect((await threadsOf(rt)).get(threadId)?.stopReason).toBe("timeout");
    expect(ofType(await all(rt), ThreadInputRequestedEvent.type, threadId)).toHaveLength(0);
  });

  it("a run cut by the work limit asks Continue / Stop, and Continue goes on", async () => {
    const given: number[] = [];
    const agent = scripted([timesOut(given), finish("site built")]);
    const rt = start(agent.layer, { THREAD_WORK_LIMIT_MS: "60000" });
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "needs_input");
    // Given what was left of the limit, not its run's 15 min.
    expect(given[0]).toBeLessThanOrEqual(60_000);
    const { ask, card } = await limitQuestion(rt, threadId);
    expect(ask.data).toMatchObject({
      kind: "question",
      limit: "work",
      question: workLimitQuestion(60_000),
      options: ["Continue", "Stop"],
      handoff: "half the site is built",
    });
    expect(workLimitQuestion(4 * 3_600_000)).toBe("I have used my 4 hours; continue?");
    expect(card.data.prompt?.buttons.map((b) => b.label)).toEqual(["Continue", "Stop"]);
    await clientPost(rt, MessageActionSelectedEvent.type, { messageId: card.id, selected: "Continue", buttonId: "0" });
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    const view = (await threadsOf(rt)).get(threadId)!;
    expect(view.workGrants).toBe(1);
    expect(agent.calls[1]!.tools.length).toBeGreaterThan(0);
    // Continue added a whole limit: two allowed, a few ms of it used.
    expect(agent.calls[1]!.timeoutMs).toBeGreaterThan(110_000);
    expect(agent.calls[1]!.timeoutMs).toBeLessThanOrEqual(120_000);
  });

  it("Stop ends it with a last answer, without tools", async () => {
    const agent = scripted([timesOut([]), finish("Here is what I built so far.")]);
    const rt = start(agent.layer, { THREAD_WORK_LIMIT_MS: "60000" });
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "needs_input");
    const { card } = await limitQuestion(rt, threadId);
    await clientPost(rt, MessageActionSelectedEvent.type, { messageId: card.id, selected: "Stop", buttonId: "1" });
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    const last = agent.calls[1]!;
    expect(last.tools).toEqual([]);
    expect(last.maxSteps).toBe(1);
    expect(last.system).toContain("You have used all the work time");
    const view = (await threadsOf(rt)).get(threadId)!;
    expect(view.workGrants).toBe(0);
    expect(view.answer).toBe("Here is what I built so far.");
  });

  it("counts work, not waiting: time spent waiting for a job is not work", async () => {
    const agent = scripted([startJob("work.sh"), finish("done")]);
    const rt = start(agent.layer);
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "completed", 8000);
    const view = (await threadsOf(rt)).get(threadId)!;
    const events = await all(rt);
    const started = events.find((e) => e.id === threadId)!.timestamp;
    const ended = ofType(events, ThreadCompletedEvent.type, threadId)[0]!.timestamp;
    const waitedFrom = events.find((e) => e.type === "ThreadJobAwaitedEvent")!.timestamp;
    const resumedAt = ofType(events, ThreadResumedEvent.type, threadId)[0]!.timestamp;
    expect(view.workMs).toBe(waitedFrom - started + (ended - resumedAt));
    expect(view.workMs).toBeLessThan(ended - started);
  });

  /**
   * A run that spends tokens: it says what budget it was given, and stops
   * at it (`token_limit`) when it spent that much, or completes.
   */
  const spends =
    (input: number, output: number, given: Array<number | undefined>, answer = "half the site is built"): Step =>
    (opts) =>
      Effect.sync(() => {
        given.push(opts.tokenBudget);
        const over = opts.tokenBudget !== undefined && input + output >= opts.tokenBudget;
        return {
          answer,
          steps: [],
          stopReason: over ? ("token_limit" as const) : ("completed" as const),
          usage: { inputTokens: input, outputTokens: output },
        };
      });

  it("a run that spends the token budget asks Continue / Stop, and Continue grants as much again", async () => {
    const given: Array<number | undefined> = [];
    const agent = scripted([spends(900, 200, given), spends(300, 50, given, "site built")]);
    const rt = start(agent.layer, { THREAD_TOKEN_LIMIT: "1000" });
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "needs_input");
    expect(given[0]).toBe(1000);
    const { ask, card } = await limitQuestion(rt, threadId);
    expect(ask.data).toMatchObject({
      kind: "question",
      limit: "tokens",
      question: tokenLimitQuestion(1000),
      options: ["Continue", "Stop"],
      handoff: "half the site is built",
      tokens: { input: 900, output: 200 },
    });
    expect(tokenLimitQuestion(2_000_000)).toBe(
      "I have used my token budget (2,000,000 tokens); continue?",
    );
    await clientPost(rt, MessageActionSelectedEvent.type, { messageId: card.id, selected: "Continue", buttonId: "0" });
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    // Two budgets allowed, 1,100 spent: 900 left, and tools again.
    expect(given[1]).toBe(900);
    expect(agent.calls[1]!.tools.length).toBeGreaterThan(0);
    const view = (await threadsOf(rt)).get(threadId)!;
    expect(view).toMatchObject({ tokenGrants: 1, workGrants: 0, tokens: { input: 1200, output: 250 } });
    const end = ofType<ThreadCompletedData>(await all(rt), ThreadCompletedEvent.type, threadId)[0]!;
    expect(end.data).toMatchObject({ stopReason: "completed", tokens: { input: 300, output: 50 } });

    // thread_status says what it spent.
    const t = await threadsOf(rt);
    const status = makeThreadTools(t, {}).find((x) => x.name === "thread_status") as AgentTool<
      Record<string, unknown>
    >;
    expect(await rt.runPromise(status.execute({ threadId }))).toMatchObject({ tokensUsed: 1450 });
  });

  it("Stop at the token limit ends it with a last answer, without tools", async () => {
    const given: Array<number | undefined> = [];
    const agent = scripted([spends(900, 200, given), finish("Here is what I built so far.")]);
    const rt = start(agent.layer, { THREAD_TOKEN_LIMIT: "1000" });
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "needs_input");
    const { card } = await limitQuestion(rt, threadId);
    await clientPost(rt, MessageActionSelectedEvent.type, { messageId: card.id, selected: "Stop", buttonId: "1" });
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    const last = agent.calls[1]!;
    expect(last.tools).toEqual([]);
    expect(last.maxSteps).toBe(1);
    expect(last.tokenBudget).toBeUndefined();
    expect(last.system).toContain("You have used all the tokens");
    const view = (await threadsOf(rt)).get(threadId)!;
    expect(view.tokenGrants).toBe(0);
    expect(view.answer).toBe("Here is what I built so far.");
  });

  it("a thread over its tokens from earlier runs asks before it runs again", async () => {
    // The first run's last call went past the budget, but it completed.
    const pastIt: Step = () =>
      Effect.succeed({
        answer: "done",
        steps: [],
        stopReason: "completed" as const,
        usage: { inputTokens: 1500, outputTokens: 600 },
      });
    const over = scripted([pastIt, finish("x")]);
    const rt2 = start(over.layer, { THREAD_TOKEN_LIMIT: "2000" });
    const id2 = await spawn(rt2, "Another site");
    await until(async () => (await stateOf(rt2, id2)) === "completed");
    const t2 = await threadsOf(rt2);
    await rt2.runPromise(t2.send(id2, "and the footer"));
    await until(async () => (await stateOf(rt2, id2)) === "needs_input");
    // It asked without a model call.
    expect(over.calls).toHaveLength(1);
    const { ask } = await limitQuestion(rt2, id2);
    expect(ask.data).toMatchObject({ limit: "tokens", question: tokenLimitQuestion(2000) });
    expect(ask.data.tokens).toBeUndefined();
  });

  it("THREAD_TOKEN_LIMIT=0 turns the token cap off", async () => {
    const given: Array<number | undefined> = [];
    const agent = scripted([spends(3_000_000, 1_000_000, given, "done"), spends(10, 10, given, "again")]);
    const rt = start(agent.layer, { THREAD_TOKEN_LIMIT: "0" });
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    const t = await threadsOf(rt);
    await rt.runPromise(t.send(threadId, "more"));
    await until(async () => agent.calls.length === 2 && (await stateOf(rt, threadId)) === "completed");
    expect(given).toEqual([undefined, undefined]);
    expect(ofType(await all(rt), ThreadInputRequestedEvent.type, threadId)).toHaveLength(0);
    expect((await threadsOf(rt)).get(threadId)!.tokens).toEqual({ input: 3_000_010, output: 1_000_010 });
  });

  it("the default budget is 2,000,000 tokens", async () => {
    const given: Array<number | undefined> = [];
    const agent = scripted([spends(1, 1, given, "done")]);
    const rt = start(agent.layer);
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    expect(given).toEqual([2_000_000]);
    expect((await threadsOf(rt)).tokenLimit).toBe(2_000_000);
  });

  it("five run at once; a sixth is refused; one waiting for a job holds no slot", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const blocks: Step = (opts) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => gate);
        return yield* finish("ok")(opts);
      });
    const agent = scripted([startJob("long.sh"), blocks, blocks, blocks, blocks, blocks, blocks]);
    const rt = start(agent.layer);
    const waiter = await spawn(rt, "Waits for a job");
    await until(async () => (await stateOf(rt, waiter)) === "needs_input");
    const t = await threadsOf(rt);
    expect(t.maxThreads).toBe(5);
    for (const n of [1, 2, 3, 4, 5]) await spawn(rt, `Busy ${n}`);
    const refused = await rt.runPromise(
      Effect.result(t.spawn({ title: "One too many", goal: "x" })),
    );
    expect(refused._tag).toBe("Failure");
    open();
    await t.cancel(waiter).pipe(rt.runPromise);
  });
});
