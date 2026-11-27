import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { LanguageModelError } from "../runtime/runtime.errors";
import {
  apiKeyAuth,
  makeTokenCommandAuth,
  parseTokenOutput,
  readTokenCommand,
  type TokenCredentials,
} from "./language-model.anthropic";

/** A fake token command that hands out token-1, token-2, … and counts its calls. */
const fakeAnt = (expiresInS: number | undefined, clock: { now: number }) => {
  let calls = 0;
  const read = Effect.sync((): TokenCredentials => {
    calls += 1;
    return {
      access_token: `token-${calls}`,
      expires_at:
        expiresInS === undefined
          ? undefined
          : Math.floor(clock.now / 1000) + expiresInS,
    };
  });
  return { read, calls: () => calls };
};

describe("Anthropic auth", () => {
  it("sends an API key as x-api-key", async () => {
    expect(await Effect.runPromise(apiKeyAuth("k"))).toEqual({
      "x-api-key": "k",
    });
  });

  it("sends the token as a Bearer header and reuses it", async () => {
    const clock = { now: 1_000_000_000_000 };
    const ant = fakeAnt(8 * 3600, clock);
    const auth = makeTokenCommandAuth(ant.read, () => clock.now);

    expect(await Effect.runPromise(auth)).toEqual({
      authorization: "Bearer token-1",
    });
    clock.now += 60 * 60_000;
    expect(await Effect.runPromise(auth)).toEqual({
      authorization: "Bearer token-1",
    });
    expect(ant.calls()).toBe(1);
  });

  it("runs the command again five minutes before the token expires", async () => {
    const clock = { now: 1_000_000_000_000 };
    const ant = fakeAnt(3600, clock);
    const auth = makeTokenCommandAuth(ant.read, () => clock.now);

    await Effect.runPromise(auth);
    clock.now += 54 * 60_000;
    expect(await Effect.runPromise(auth)).toEqual({
      authorization: "Bearer token-1",
    });
    clock.now += 2 * 60_000;
    expect(await Effect.runPromise(auth)).toEqual({
      authorization: "Bearer token-2",
    });
  });

  it("trusts a token without expires_at for two minutes", async () => {
    const clock = { now: 1_000_000_000_000 };
    const ant = fakeAnt(undefined, clock);
    const auth = makeTokenCommandAuth(ant.read, () => clock.now);

    await Effect.runPromise(auth);
    clock.now += 90_000;
    await Effect.runPromise(auth);
    expect(ant.calls()).toBe(1);
    clock.now += 60_000;
    await Effect.runPromise(auth);
    expect(ant.calls()).toBe(2);
  });

  it("runs the command once when requests arrive together", async () => {
    const clock = { now: 1_000_000_000_000 };
    const ant = fakeAnt(3600, clock);
    const auth = makeTokenCommandAuth(ant.read, () => clock.now);

    await Effect.runPromise(
      Effect.all([auth, auth, auth, auth], { concurrency: "unbounded" }),
    );
    expect(ant.calls()).toBe(1);
  });

  it("does not cache a failure", async () => {
    let fail = true;
    const read: Effect.Effect<TokenCredentials, LanguageModelError> =
      Effect.suspend(() =>
        fail
          ? Effect.fail(new LanguageModelError({ message: "not signed in" }))
          : Effect.succeed({ access_token: "ok" }),
      );
    const auth = makeTokenCommandAuth(read);

    await expect(Effect.runPromise(auth)).rejects.toThrow("not signed in");
    fail = false;
    expect(await Effect.runPromise(auth)).toEqual({
      authorization: "Bearer ok",
    });
  });

  it("reads ant's JSON and a bare token alike", () => {
    expect(
      parseTokenOutput('{"access_token":"t","expires_at":1700000000,"type":"x"}'),
    ).toEqual({ access_token: "t", expires_at: 1700000000 });
    expect(parseTokenOutput("sk-ant-oat01-abc\n")).toEqual({
      access_token: "sk-ant-oat01-abc",
    });
    expect(parseTokenOutput("")).toBeNull();
    expect(parseTokenOutput('{"nope":1}')).toBeNull();
    expect(parseTokenOutput("two words")).toBeNull();
  });

  it("runs a real command, and never puts its stdout in an error", async () => {
    expect(await Effect.runPromise(readTokenCommand("echo tok-1"))).toEqual({
      access_token: "tok-1",
    });
    const err = await Effect.runPromise(
      Effect.flip(
        readTokenCommand("printf '%s%s' tok- en-9; echo boom >&2; exit 3"),
      ),
    );
    expect(err.message).toContain("boom");
    expect(err.message).not.toContain("tok-en-9");
  });
});
