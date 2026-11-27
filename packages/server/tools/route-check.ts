/**
 * Does a message still reach the handler it should?
 *
 * Run it, don't guess:  npx tsx tools/route-check.ts   (from packages/server)
 *
 * It loads the repo's plugins/ and your plugin folder (`~/.config/laika`, or
 * `$XDG_CONFIG_HOME/laika`); run it with NODE_PATH="$PWD/../../node_modules".
 * That folder may carry its own cases in a `route-cases.json` beside its
 * plugins: a JSON array of the same `[expected, message]` pairs as CASES.
 *
 * Deliberately a tool and not a jest test. It loads the real MiniLM and every
 * installed skill's examples, which is slow and needs the model on disk — that
 * belongs in a thing you run when you touch routing, not in `npm test`. With a
 * TYPESAFE_API_KEY set it also makes one real API call per case, which is
 * another reason it is not in the default suite.
 *
 * Why it exists: the classifier's behaviour is emergent from ~40 example sets
 * across every skill, so a change to ONE skill's examples — or to the
 * normalisation every example passes through — can silently move an unrelated
 * message. Reading the diff cannot tell you that. This can.
 *
 * It reports the two tiers SIDE BY SIDE (see core/router.service.ts):
 *
 *   M  what the local MiniLM classifier decides on its own, at its threshold
 *   J  what the router actually decides, escalating to the DecisionModel below the
 *      fast path — this is the column that reflects production
 *
 * so a regression in either one is visible, and so is the case where the remote
 * tier is carrying a message the local one gets wrong. With no key the J column
 * is the same decision as M, which is exactly what production does then too.
 *
 * Add a case whenever you fix a misroute, so it cannot come back.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Layer } from "effect";
import { Classifier } from "../core/classifier.service";
import { Router } from "../core/router.service";
import { DecisionModel } from "../core/decision-model.service";
import { discoverSkills } from "../plugins/plugins.loader";
import { userPluginDir } from "../runtime/runtime.config";

/**
 * `[expected intent id, message]`. `null` = should fall through to the
 * responder. A list of ids means any of them is acceptable — two skills
 * genuinely overlap (the calendar pair), and pinning one of them would be
 * asserting something this tool cannot know.
 */
type Case = readonly [string | readonly string[] | null, string];

const CASES: ReadonlyArray<Case> = [
  // --- the bundled plugins ----------------------------------------------
  ["notes.manage", "create a note about my reading list"],
  ["notes.manage", "send me my reading list note"],
  ["laika.about", "what can you do?"],

  // --- must NOT route: conversation, knowledge, creative -----------------
  // Every one of these is a message MiniLM matched to a skill on sentence
  // shape alone. "write me a haiku about rain" scoring 0.56 against a
  // weather plugin's examples is the clearest case for a tier that reads.
  [null, "how are you feeling today?"],
  [null, "explain how a transformer neural network works"],
  [null, "thanks, that helped"],
  [null, "what's the capital of Australia?"],
  [null, "write me a haiku about rain"],
  [null, "why do cats purr?"],

  // --- paraphrases: the same intent, none of the example wording ---------
  ["alarm.setTime", "wake me up at 6:30"],
  ["routine.unblock", "I can't seem to get started on anything today"],
  ["routine.trackWeight", "stepped on the scale this morning: 81.2"],
  ["memory.remember", "for future reference, I'm allergic to shellfish"],
];

const ok = (
  want: string | readonly string[] | null,
  got: string | null,
): boolean => {
  if (want === null) return got === null;
  if (got === null) return false;
  return typeof want === "string" ? want === got : want.includes(got);
};

const label = (want: string | readonly string[] | null): string =>
  want === null
    ? "(fallback)"
    : typeof want === "string"
      ? want
      : want.join("|");

const main = Effect.gen(function* () {
  const classifier = yield* Classifier;
  const router = yield* Router;
  const decisions = yield* DecisionModel;
  const pluginDirs = [
    userPluginDir(process.env.XDG_CONFIG_HOME).replace(/^~(?=\/|$)/, process.env.HOME ?? "~"),
  ];
  const extraCases = pluginDirs.flatMap((dir): Case[] => {
    const file = path.resolve(dir, "route-cases.json");
    return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as Case[]) : [];
  });
  const cases = [...CASES, ...extraCases];
  const skills = (yield* Effect.promise(() =>
    Promise.all(["../../plugins", ...pluginDirs].map(discoverSkills)),
  )).flat();

  for (const skill of skills) {
    for (const [handler, trigger] of Object.entries(skill.handlers)) {
      if ((trigger as { kind: string }).kind !== "message") continue;
      const examples = (trigger as { examples: string[] }).examples;
      yield* classifier.register(`${skill.name}.${handler}`, examples);
      yield* router.register(`${skill.name}.${handler}`, examples);
    }
  }

  if (!classifier.available) {
    console.log("MiniLM unavailable — cannot check routing.");
    return 0;
  }

  console.log(
    `${skills.length} skills · MiniLM threshold ${classifier.threshold} · ` +
      (router.available
        ? `DecisionModel ${decisions.id} below ${router.fastPath}`
        : "DecisionModel OFF (no key / disabled) — J mirrors M") +
      "\n",
  );

  let failedM = 0;
  let failedJ = 0;
  const started = Date.now();

  for (const [want, message] of cases) {
    // The local tier on its own, exactly as it decided before the router.
    const ranked = yield* classifier.classify(message);
    const localTop = ranked[0];
    const gotM =
      localTop && localTop.score >= classifier.threshold ? localTop.id : null;

    // What production actually does.
    const decision = yield* router.route(message);
    const gotJ = decision.id;

    const okM = ok(want, gotM);
    const okJ = ok(want, gotJ);
    if (!okM) failedM++;
    if (!okJ) failedJ++;

    const score = localTop ? localTop.score.toFixed(2) : "----";
    const conf = decision.confidence.toFixed(2);
    console.log(
      `M:${okM ? "ok  " : "FAIL"} ${(gotM ?? "-").padEnd(24)} ${score}  ` +
        `J:${okJ ? "ok  " : "FAIL"} ${(gotJ ?? "-").padEnd(24)} ${conf} ` +
        `${decision.via.padEnd(6)}` +
        `${okJ ? "" : `  want ${label(want)}`}  "${message}"`,
    );
  }

  const n = cases.length;
  console.log(
    `\nMiniLM alone: ${n - failedM}/${n}` +
      `   ·   router: ${n - failedJ}/${n}` +
      `   (${((Date.now() - started) / 1000).toFixed(1)}s)`,
  );
  // Only the router's own result gates: it is what runs in production.
  return failedJ;
});

// One merged layer, not three nested `provide`s: Effect memoises a layer by
// identity within a single build, so Classifier.Default is constructed once —
// three separate provides would each open their own scope and load MiniLM again.
Effect.runPromise(
  Effect.provide(main, [
    Classifier.Default,
    DecisionModel.Default,
    Router.Default,
  ]),
)
  .then((failed) => process.exit(failed === 0 ? 0 : 1))
  .catch((err) => {
    console.error(err);
    process.exit(2);
  });
