/**
 * Tests for the root ESLint v9 deterministic architecture & filename safeguard
 * (`eslint.config.mjs`):
 *
 * 1. Verifies the live repository passes ESLint (`eslint.config.mjs`) with zero
 *    errors across `packages/`.
 * 2. Verifies the ESLint AST rules catch:
 *    - Impure state actions (`fetch(...)` or UI imports in `*.actions.ts` / `*.machine.ts`)
 *    - Inline functions inside `*MachineSpec` (`laika/pure-statechart-spec`)
 *    - Side effects (`Effect.runFork(...)` or `fetch(...)`) and React imports in the view's `*.ui.ts`
 *    - UI imports (`react`) in Effect `*.commands.ts` / `*.effects.ts`
 *    - The same for the call machine, its view and its host
 *    - Ambiguous generic filenames (`model.ts`, `machine.ts`) and `.machine.gen.ts` files (`laika/filename-convention`)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { ESLint, Linter } from "eslint";
import eslintConfig, { CANONICAL_VERSIONS } from "../../../eslint.config.mjs";

const repoRoot = path.resolve(__dirname, "../../..");

test("live repository passes all ESLint XState / React / Effect & filename rules", async () => {
  const eslint = new ESLint({
    cwd: repoRoot,
    overrideConfigFile: path.join(repoRoot, "eslint.config.mjs"),
  });
  const results = await eslint.lintFiles(["packages/"]);
  const errors = results.flatMap((r) =>
    r.messages
      .filter((m) => m.severity === 2)
      .map((m) => `${path.relative(repoRoot, r.filePath)}:${m.line} [${m.ruleId}] ${m.message}`),
  );
  assert.deepEqual(
    errors,
    [],
    `ESLint architecture violations:\n${errors.join("\n")}`,
  );
});

test("ESLint rules catch impure state actions, inline functions in *MachineSpec, side effects in the view, UI imports in Effect modules, and ambiguous filenames", () => {
  const linter = new Linter({ configType: "flat" });

  // 1. Pure state (`app.actions.ts`) calling `fetch()` or importing React
  const stateMessages = linter.verify(
    `import React from "react";\nexport const bad = () => fetch("/api/events");\n`,
    eslintConfig as any,
    { filename: path.join(repoRoot, "packages/client/client-core/app/app.actions.ts") },
  );
  const stateRules = new Set(stateMessages.map((m) => m.ruleId));
  assert.ok(stateRules.has("no-restricted-imports"), "must catch react import in pure state");
  assert.ok(stateRules.has("no-restricted-syntax"), "must catch fetch() call in pure state");

  // 2. Inline function inside `*MachineSpec` in `app.machine.ts`
  const specMessages = linter.verify(
    `export const appMachineSpec = { id: "app", on: { GO: () => {} } };\n`,
    eslintConfig as any,
    { filename: path.join(repoRoot, "packages/client/client-core/app/app.machine.ts") },
  );
  assert.ok(
    specMessages.some((m) => m.ruleId === "laika/pure-statechart-spec"),
    "must catch inline function inside *MachineSpec",
  );

  // 3. The view (`chat.ui.ts`) running `Effect.runFork` or importing React
  const uiMessages = linter.verify(
    `import React from "react";\nexport const view = () => Effect.runFork(null as any);\n`,
    eslintConfig as any,
    { filename: path.join(repoRoot, "packages/client/view/chat.ui.ts") },
  );
  const uiRules = new Set(uiMessages.map((m) => m.ruleId));
  assert.ok(uiRules.has("no-restricted-imports"), "must catch react import in the view");
  assert.ok(uiRules.has("no-restricted-syntax"), "must catch Effect.runFork in the view");

  // 4. Effect I/O (`app.effects.ts`) importing React or missing `"effect"` import
  const effectMessages = linter.verify(
    `import React from "react";\nexport const cmd = 1;\n`,
    eslintConfig as any,
    { filename: path.join(repoRoot, "packages/client/client-core/app/app.effects.ts") },
  );
  const effectRules = new Set(effectMessages.map((m) => m.ruleId));
  assert.ok(effectRules.has("no-restricted-imports"), "must catch react import in Effect module");
  assert.ok(effectRules.has("laika/effect-io-requires-effect"), "must require importing from effect");

  // 5. Ambiguous generic filename (`packages/client/view/chat-bad/model.ts`) and `.machine.gen.ts`
  const filenameMessages = linter.verify(
    `export const x = 1;\n`,
    eslintConfig as any,
    { filename: path.join(repoRoot, "packages/client/view/chat-bad/model.ts") },
  );
  assert.ok(
    filenameMessages.some((m) => m.ruleId === "laika/filename-convention"),
    "must catch ambiguous generic filename model.ts",
  );

  const codegenMessages = linter.verify(
    `export const x = 1;\n`,
    eslintConfig as any,
    { filename: path.join(repoRoot, "packages/client/client-core/app/foo.machine.gen.ts") },
  );
  assert.ok(
    codegenMessages.some((m) => m.ruleId === "laika/filename-convention"),
    "must catch banned .machine.gen.ts file",
  );

  // 6. The call machine is held to the same rules as the app machine
  const rulesFor = (file: string, code: string) =>
    new Set(
      linter
        .verify(code, eslintConfig as any, { filename: path.join(repoRoot, file) })
        .map((m) => m.ruleId),
    );
  const impure = `import React from "react";\nexport const bad = () => fetch("/api/call");\n`;
  for (const file of [
    "packages/client/client-core/call/call.actions.ts",
    "packages/client/view/call.model.ts",
    "packages/client/view/call.ui.ts",
  ]) {
    const rules = rulesFor(file, impure);
    assert.ok(rules.has("no-restricted-imports"), `must catch react import in ${file}`);
    assert.ok(rules.has("no-restricted-syntax"), `must catch fetch() in ${file}`);
  }
  assert.ok(
    rulesFor(
      "packages/client/client-core/call/call.machine.ts",
      `export const callMachineSpec = { on: { GO: () => {} } };\n`,
    ).has("laika/pure-statechart-spec"),
    "must catch inline function inside callMachineSpec",
  );
  for (const host of ["app-machine.ts", "call-machine.ts"]) {
    assert.ok(
      rulesFor(`packages/client/client-core/${host}`, `export const x = 1;\n`).has(
        "laika/xstate-effect-host",
      ),
      `${host} must be hosted through @xstate/effect`,
    );
  }

  // 7. The server's quartets: the approvals (actions/) are held to the gate's rules
  for (const domain of ["gate", "actions"]) {
    const dir = `packages/server/${domain}`;
    for (const role of ["actions", "machine"]) {
      const rules = rulesFor(`${dir}/${domain}.${role}.ts`, impure);
      assert.ok(rules.has("no-restricted-imports"), `must catch react import in ${domain}.${role}.ts`);
      assert.ok(rules.has("no-restricted-syntax"), `must catch fetch() in ${domain}.${role}.ts`);
    }
    assert.ok(
      rulesFor(
        `${dir}/${domain}.machine.ts`,
        `export const badMachineSpec = { on: { GO: () => {} } };\n`,
      ).has("laika/pure-statechart-spec"),
      `must catch inline function inside the ${domain} MachineSpec`,
    );
    const effectRules = rulesFor(`${dir}/${domain}.effects.ts`, `import React from "react";\nexport const x = 1;\n`);
    assert.ok(effectRules.has("no-restricted-imports"), `must catch react import in ${domain}.effects.ts`);
    assert.ok(
      effectRules.has("laika/effect-io-requires-effect"),
      `${domain}.effects.ts must import from effect`,
    );
    assert.ok(
      rulesFor(`${dir}/${domain}.service.ts`, `export const x = 1;\n`).has("laika/xstate-effect-host"),
      `${domain}.service.ts must be hosted through @xstate/effect`,
    );
    assert.ok(
      rulesFor(`${dir}/${domain}.service.ts`, `export const x = () => Effect.runPromise(y);\n`).has(
        "no-restricted-syntax",
      ),
      `${domain}.service.ts must not call Effect.run*`,
    );
  }

  assert.equal(CANONICAL_VERSIONS.xstate, "6.0.0-beta.3");
  assert.equal(CANONICAL_VERSIONS["@xstate/effect"], "1.0.0-beta.2");
});
