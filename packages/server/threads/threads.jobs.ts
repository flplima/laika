import { spawn as spawnProcess, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Duration, Effect, Fiber, type Scope } from "effect";
import {
  ThreadJobFinishedEvent,
  ThreadJobProgressEvent,
  ThreadJobStartedEvent,
  type ThreadJobFinishedData,
  type ThreadJobOutcome,
  type ThreadJobProgressData,
  type ThreadJobStartedData,
} from "@laika/shared/events";
import { uuidv7 } from "@laika/shared/uuid-v7";
import type { Events, ServerEvent } from "../events/events.service";
import { resolveSkillScript, type SkillDoc } from "../plugins/plugin-docs";
import { withCausation } from "../runtime/runtime.causation";
import { ThreadError } from "../runtime/runtime.errors";
import { formatDuration } from "./threads.followups";

/**
 * A thread's background jobs (docs/agent-threads.md, "Background jobs"): a
 * skill script that may run for hours, started by `start_job`, its output
 * streamed to a file, its progress logged now and then, its end sent to the
 * thread as a message. The fold is pure; the runner owns the processes.
 *
 * Jobs are this server's: only the server that started one runs it, so the
 * fold reads only its own events, and at boot a job it shows running was cut
 * off by the restart (processes do not survive one): it ends as `unknown`,
 * and its thread is told, never started again behind its back.
 */

/** Most jobs one thread may have running at once. */
export const MAX_THREAD_JOBS = 3;
/** How much of a job's output its result carries. */
export const JOB_TAIL_CHARS = 4_000;
/** The longest progress line kept. */
const MAX_PROGRESS_CHARS = 200;
/** Most files a job's result lists. */
const MAX_FILES = 50;
/** After SIGTERM, how long a job has before SIGKILL. */
const KILL_GRACE_MS = 5_000;

export interface JobView {
  /** The ThreadJobStartedEvent's id. */
  readonly id: string;
  readonly threadId: string;
  readonly run: number;
  readonly title: string;
  readonly skill: string;
  readonly script: string;
  readonly outputPath: string;
  readonly filesDir: string;
  readonly timeoutMs: number;
  readonly startedAt: number;
  readonly state: "running" | "finished";
  readonly lastLine?: string;
  /** Once finished: how, and what it left. */
  readonly finished?: ThreadJobFinishedData;
}

/** Apply one event to the job table. Pure; ignores what is not a job's. */
export const applyJobEvent = (jobs: Map<string, JobView>, event: ServerEvent): void => {
  if (event.type === ThreadJobStartedEvent.type) {
    const d = event.data as ThreadJobStartedData;
    jobs.set(event.id, {
      id: event.id,
      threadId: d.threadId,
      run: d.run ?? 0,
      title: d.title,
      skill: d.skill,
      script: d.script,
      outputPath: d.outputPath,
      filesDir: d.filesDir,
      timeoutMs: d.timeoutMs,
      startedAt: event.timestamp,
      state: "running",
    });
    return;
  }
  if (event.type === ThreadJobProgressEvent.type) {
    const d = event.data as ThreadJobProgressData;
    const job = jobs.get(d.jobId);
    if (job?.state === "running") jobs.set(job.id, { ...job, lastLine: d.line });
    return;
  }
  if (event.type === ThreadJobFinishedEvent.type) {
    const d = event.data as ThreadJobFinishedData;
    const job = jobs.get(d.jobId);
    if (job?.state === "running") jobs.set(job.id, { ...job, state: "finished", finished: d });
  }
};

export const foldJobs = (events: Iterable<ServerEvent>): Map<string, JobView> => {
  const jobs = new Map<string, JobView>();
  for (const e of events) applyJobEvent(jobs, e);
  return jobs;
};

const OUTCOME_LINES: Record<ThreadJobOutcome, (job: JobView, d: ThreadJobFinishedData) => string> =
  {
    ok: () => "it finished (exit code 0)",
    failed: (_job, d) =>
      d.exitCode !== undefined ? `it failed (exit code ${d.exitCode})` : `it could not run: ${d.error ?? "unknown error"}`,
    timeout: (job) => `it ran past its limit of ${formatDuration(job.timeoutMs)} and was killed`,
    cancelled: () => "it was stopped, with its thread",
    unknown: () =>
      "the server restarted while it ran, and it was cut off: whether it did its work is unknown. " +
      "It was not started again; check its output before you run it again",
  };

/** A job's result as the thread reads it, in the message that resumes it. */
export const jobResultText = (job: JobView, d: ThreadJobFinishedData): string =>
  [
    `Your background job ${job.id} "${job.title}" (${job.skill}/${job.script}) ended after ` +
      `${formatDuration(Math.max(1_000, d.durationMs))}: ${OUTCOME_LINES[d.outcome](job, d)}.`,
    d.files.length > 0 ? `Files it wrote:\n${d.files.map((f) => `- ${f}`).join("\n")}` : "",
    `Its whole output is in ${job.outputPath}.`,
    d.tail ? `The end of its output:\n${d.tail}` : "It printed nothing.",
  ]
    .filter(Boolean)
    .join("\n\n");

/** What `start_job` takes, checked by the tool. */
export interface StartJobInput {
  readonly skill: string;
  readonly script: string;
  readonly args: ReadonlyArray<string>;
  readonly title: string;
}

/** The last `max` chars of a file, from a line start when it can; "" when none. */
export const fileTail = (file: string, max = JOB_TAIL_CHARS): string => {
  try {
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - max);
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const text = buf.toString("utf8");
      const cut = start > 0 ? text.slice(text.indexOf("\n") + 1 || 0) : text;
      return cut.trim();
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
};

/** The files under `dir`, as paths, at most {@link MAX_FILES}. */
export const filesIn = (dir: string): string[] => {
  const out: string[] = [];
  const walk = (d: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= MAX_FILES) return;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(p);
    }
  };
  walk(dir);
  return out;
};

/** A running job's process, as the runner keeps it. */
interface Running {
  readonly child: ChildProcess;
  /** Resolves once the process is gone and its output file is flushed. */
  readonly closed: Promise<{ code: number | null; error?: string }>;
  /** Set when its thread is cancelled: it ends `cancelled`. */
  cancelled: boolean;
  readonly lastLine: string;
}

/** Kill a job's whole process group: TERM now, KILL if it lingers. */
const killGroup = (child: ChildProcess): void => {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const send = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        /* gone */
      }
    }
  };
  send("SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) send("SIGKILL");
  }, KILL_GRACE_MS);
  timer.unref();
};

export interface JobRunnerDeps {
  readonly events: Events["Service"];
  /** Where job folders go (`THREAD_JOBS_DIR`). */
  readonly dir: string;
  /** A job is killed after this long (`THREAD_JOB_TIMEOUT_MS`). */
  readonly timeoutMs: number;
  /** At most one progress event per job this often (`THREAD_JOB_PROGRESS_MS`). */
  readonly progressMs: number;
  /** This server's jobs, folded from the log. */
  readonly jobs: Map<string, JobView>;
  readonly scope: Scope.Scope;
  /** Tell the thread how its job ended (a ThreadMessageSentEvent with `jobId`). */
  readonly report: (job: JobView, data: ThreadJobFinishedData) => Effect.Effect<void>;
}

export const makeJobRunner = (deps: JobRunnerDeps) => {
  const { events, jobs } = deps;
  const running = new Map<string, Running>();

  const emitApplied = (input: { type: string; data: unknown }) =>
    events.emit(input).pipe(
      Effect.tap((event) => Effect.sync(() => applyJobEvent(jobs, event))),
    );

  /** Log a job's end, then tell its thread (unless its thread was cancelled). */
  const finish = (job: JobView, data: Omit<ThreadJobFinishedData, "jobId" | "threadId">) =>
    Effect.gen(function* () {
      const full: ThreadJobFinishedData = { jobId: job.id, threadId: job.threadId, ...data };
      yield* emitApplied({ type: ThreadJobFinishedEvent.type, data: full }).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning(`Threads: could not log the end of job ${job.id}: ${String(cause)}`),
        ),
        Effect.ignore,
      );
      if (data.outcome !== "cancelled") yield* deps.report(job, full);
    }).pipe((eff) => withCausation(job.id, eff));

  /** The job's process from start to end; runs on its own fiber. */
  const supervise = (job: JobView, child: ChildProcess, state: Running) =>
    Effect.gen(function* () {
      const started = Date.now();
      // Progress: the last non-empty stdout line, at most once per interval.
      let sent = "";
      const progress = yield* Effect.forkChild(
        Effect.forever(
          Effect.gen(function* () {
            yield* Effect.sleep(Duration.millis(deps.progressMs));
            const line = state.lastLine;
            if (!line || line === sent) return;
            sent = line;
            yield* emitApplied({
              type: ThreadJobProgressEvent.type,
              data: { jobId: job.id, threadId: job.threadId, line } satisfies ThreadJobProgressData,
            }).pipe(Effect.ignore);
          }),
        ).pipe((eff) => withCausation(job.id, eff)),
      );
      const exited = Effect.promise(() => state.closed);
      const ran = yield* exited.pipe(Effect.timeoutOption(Duration.millis(job.timeoutMs)));
      let outcome: ThreadJobOutcome;
      let exit: { code: number | null; error?: string };
      if (ran._tag === "None") {
        killGroup(child);
        exit = yield* exited.pipe(
          Effect.timeoutOption(Duration.millis(KILL_GRACE_MS * 2)),
          Effect.map((o) => (o._tag === "Some" ? o.value : { code: null })),
        );
        outcome = state.cancelled ? "cancelled" : "timeout";
      } else {
        exit = ran.value;
        outcome = state.cancelled
          ? "cancelled"
          : exit.error && exit.code === null
            ? "failed"
            : exit.code === 0
              ? "ok"
              : "failed";
      }
      yield* Fiber.interrupt(progress);
      running.delete(job.id);
      yield* finish(job, {
        outcome,
        ...(outcome !== "timeout" && outcome !== "cancelled" && exit.code !== null
          ? { exitCode: exit.code }
          : {}),
        tail: fileTail(job.outputPath),
        files: filesIn(job.filesDir),
        durationMs: Date.now() - started,
        ...(exit.error && exit.code === null ? { error: exit.error } : {}),
      });
    });

  /**
   * Start a skill script as a job of `threadId`'s run `run`: log its start,
   * start the process (its argv as given, no shell), and return its id at
   * once. Its end comes to the thread as a message.
   */
  const start = (
    threadId: string,
    run: number,
    doc: SkillDoc,
    input: StartJobInput,
  ): Effect.Effect<JobView, ThreadError> =>
    Effect.gen(function* () {
      if (doc.remote) {
        return yield* Effect.fail(
          new ThreadError({
            message: `${doc.name}'s scripts run on another machine; use run_script for them.`,
          }),
        );
      }
      const resolved = resolveSkillScript(doc, input.script, input.args);
      if (!resolved.ok) return yield* Effect.fail(new ThreadError({ message: resolved.reason }));
      const mine = [...jobs.values()].filter(
        (j) => j.threadId === threadId && j.state === "running",
      ).length;
      if (mine >= MAX_THREAD_JOBS) {
        return yield* Effect.fail(
          new ThreadError({
            message: `This thread already has ${MAX_THREAD_JOBS} jobs running; wait for one first.`,
          }),
        );
      }
      // The id is made now so the folder and the event can name each other.
      const id = uuidv7();
      const folder = path.resolve(deps.dir, id);
      const outputPath = path.join(folder, "output.log");
      const filesDir = path.join(folder, "files");
      yield* Effect.try({
        try: () => fs.mkdirSync(filesDir, { recursive: true }),
        catch: (cause) => new ThreadError({ message: `Could not make the job's folder: ${String(cause)}`, cause }),
      });
      const event = yield* events
        .emit({
          id,
          type: ThreadJobStartedEvent.type,
          data: {
            threadId,
            run,
            kind: "script",
            skill: doc.name,
            script: input.script,
            args: [...input.args],
            title: input.title,
            outputPath,
            filesDir,
            timeoutMs: deps.timeoutMs,
          } satisfies ThreadJobStartedData,
        })
        .pipe(
          Effect.mapError((cause) => new ThreadError({ message: "Could not log the job", cause })),
        );
      applyJobEvent(jobs, event);
      const job = jobs.get(id)!;
      const out = fs.createWriteStream(outputPath, { flags: "a" });
      const child = spawnProcess(resolved.cmd, [...resolved.argv], {
        cwd: doc.dir,
        env: { ...process.env, SKILL_DIR: doc.dir, JOB_OUTPUT_DIR: filesDir },
        stdio: ["ignore", "pipe", "pipe"],
        // Its own process group, so a kill reaches what it started too.
        detached: true,
      });
      let lastLine = "";
      let partial = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        out.write(chunk);
        partial += chunk.toString("utf8");
        const lines = partial.split("\n");
        partial = lines.pop() ?? "";
        const last = [...lines].reverse().find((l) => l.trim());
        if (last) lastLine = last.trim().slice(0, MAX_PROGRESS_CHARS);
      });
      child.stderr?.on("data", (chunk: Buffer) => out.write(chunk));
      // Gone, and its output on disk: a process that never started has an
      // error and no close; one that ran has a close (after any error).
      const closed = new Promise<{ code: number | null; error?: string }>((resolve) => {
        let failed: string | undefined;
        let over = false;
        const done = (code: number | null) => {
          if (over) return;
          over = true;
          if (partial.trim()) lastLine = partial.trim().slice(0, MAX_PROGRESS_CHARS);
          out.end(() => resolve({ code, ...(failed ? { error: failed } : {}) }));
        };
        child.once("error", (err) => {
          failed = err.message;
          if (child.pid === undefined) done(null);
        });
        child.once("close", (code) => done(code));
      });
      const state: Running = {
        child,
        closed,
        cancelled: false,
        get lastLine() {
          return lastLine;
        },
      };
      running.set(id, state);
      yield* Effect.forkIn(
        supervise(job, child, state).pipe(
          // The server is going down: the process goes with it. Its end is
          // not logged, so the next boot finds it running and ends it `unknown`.
          Effect.onInterrupt(() => Effect.sync(() => killGroup(child))),
          Effect.ensuring(Effect.sync(() => running.delete(id))),
        ),
        deps.scope,
      );
      return job;
    });

  /** Kill every job `threadId` has running: its thread was cancelled. */
  const killThread = (threadId: string): Effect.Effect<number> =>
    Effect.sync(() => {
      let n = 0;
      for (const [id, state] of running) {
        if (jobs.get(id)?.threadId !== threadId) continue;
        state.cancelled = true;
        killGroup(state.child);
        n++;
      }
      return n;
    });

  /**
   * At boot: every job the log shows running was cut off by the restart. It
   * ends `unknown`, and its thread is told so.
   */
  const finishOrphans: Effect.Effect<ReadonlyArray<JobView>> = Effect.gen(function* () {
    const orphans = [...jobs.values()].filter((j) => j.state === "running" && !running.has(j.id));
    for (const job of orphans) {
      yield* finish(job, {
        outcome: "unknown",
        tail: fileTail(job.outputPath),
        files: filesIn(job.filesDir),
        durationMs: Math.max(0, Date.now() - job.startedAt),
      });
    }
    return orphans;
  });

  /** Kill every job still running: the server is shutting down. */
  const killAll: Effect.Effect<void> = Effect.sync(() => {
    for (const state of running.values()) killGroup(state.child);
  });

  return { start, killThread, killAll, finishOrphans, isRunning: (id: string) => running.has(id) };
};
