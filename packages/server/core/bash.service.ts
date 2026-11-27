import { Context, Effect, Layer } from "effect";
import { execFile } from "node:child_process";
import { BashError } from "../runtime/runtime.errors";

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*m/g;

const makeBash = Effect.sync(() => ({
    description:
      "Runs a shell command in a sandboxed child process (with a timeout) and " +
      "returns its stdout. Skills use it for quick system/CLI tasks.",
    run: (
      command: string,
      opts: { timeoutMs?: number } = {},
    ): Effect.Effect<string, BashError> =>
      Effect.callback<string, BashError>((resume) => {
        const child = execFile(
          "/bin/sh",
          ["-c", command],
          { timeout: opts.timeoutMs ?? 30_000 },
          (err, stdout, stderr) => {
            if (err) {
              resume(
                Effect.fail(
                  new BashError({ command, stderr: stderr || err.message }),
                ),
              );
              return;
            }
            resume(Effect.succeed(stdout.replace(ANSI_RE, "").trim()));
          },
        );
        return Effect.sync(() => {
          if (!child.killed) child.kill("SIGTERM");
        });
      }),
  }));

export class Bash extends Context.Service<
  Bash,
  Effect.Success<typeof makeBash>
>()("Bash") {
  static readonly Default = Layer.effect(Bash)(makeBash);
}