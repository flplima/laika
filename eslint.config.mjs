/**
 * Root ESLint v9 Flat Configuration (`eslint.config.mjs`)
 *
 * Enforces deterministic AST and topology rules directly via ESLint (`npm run lint`,
 * IDE squiggles, and `packages/shared/statecharts/architecture.test.ts`):
 *
 *   1. XState (`xstate@6.0.0-beta.3` + `@xstate/effect@1.0.0-beta.2`)
 *      -> The state runtime (`*.machine.ts`, `*.actions.ts`, and the view's
 *         `*.model.ts` types). Zero UI imports, zero side effects, pure
 *         serializable `*MachineSpec`.
 *   2. Rendering: the platform-agnostic view (`chat.ui.ts`, `UiBuilder`)
 *      drawn by React on the web (`react@19.3.1`: `chat.react-binding.ts`,
 *      `packages/client/react/`, `packages/client-web/src/`) and by the
 *      native binding on iOS (`chat.ios-binding.ts`, `mobile.app.ts`).
 *      React only where it renders the web; zero raw I/O or `Effect.run*`
 *      in views.
 *   3. Effect (`effect@4.1.0`)
 *      -> All side effects (`*.effects.ts`, `*.service.ts`, `*.layer.ts`).
 *         Must import from `"effect"`, zero UI rendering imports.
 *   4. Self-Contained `<domain>.<role>.ts` Filenames & Quartet/Feature Topology
 *      -> Enforced via the inline `laika/*` ESLint plugin below.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import effectPlugin from "@effect/eslint-plugin";
import tseslint from "typescript-eslint";

const repoRoot = path.dirname(fileURLToPath(import.meta.url));

const RESTRICT_EFFECT_RUN = {
  selector:
    "MemberExpression[object.name='Effect'][property.name=/^run(Promise|Fork|Sync|PromiseExit|SyncExit|Callback)$/]",
  message:
    "Don't call Effect.run* outside the edge (core.main.ts, plugins/plugins.registry.ts, plugins/plugins.cron.ts) — it spawns a fresh root fiber without inheriting the caller's FiberRefs (e.g. CausationRef). Use Runtime.runPromise(rt)(...) with a runtime captured from the desired scope.",
};

const RESTRICT_THROW = {
  selector: "ThrowStatement",
  message:
    "Don't throw inside Effect code — a raw throw becomes a defect, not a typed error. Use Effect.fail(new TaggedError(...)) or Effect.tryPromise({try, catch}).",
};

export const CANONICAL_VERSIONS = {
  xstate: "6.0.0-beta.3",
  "@xstate/effect": "1.0.0-beta.2",
  effect: "4.1.0",
  react: "19.3.1",
  "react-dom": "19.3.1",
};

/** The only workspaces that may depend on React: the web renderer and its glue. */
export const REACT_WORKSPACE_PACKAGE_JSONS = new Set([
  "packages/client/package.json",
  "packages/client-web/package.json",
]);

export const WORKSPACE_PACKAGE_JSONS = [
  "package.json",
  "packages/shared/package.json",
  "packages/client/package.json",
  "packages/server/package.json",
  "packages/client-web/package.json",
  "packages/client-mobile/package.json",
];

export const AMBIGUOUS_GENERIC_BASENAMES = new Set([
  "machine.ts",
  "model.ts",
  "ui.ts",
  "commands.ts",
  "subscriptions.ts",
  "layer.ts",
  "actions.ts",
  "effects.ts",
  "types.ts",
  "layout.ts",
  "platform.ts",
  "web-binding.ts",
  "react-binding.ts",
  "hooks.ts",
  "ios-native-binding.ts",
  "ios-runtime.ts",
  "App.ts",
  "App.tsx",
  "main.ts",
  "main.tsx",
]);

const KEBAB_CASE_TS_FILE = /^[a-z0-9]+(-[a-z0-9]+)*(\.[a-z0-9-]+)*\.ts$/;

const STATECHART_QUARTETS = [
  { dir: "packages/server/gate", domain: "gate" },
  { dir: "packages/server/actions", domain: "actions" },
  { dir: "packages/client/client-core/app", domain: "app" },
  { dir: "packages/client/client-core/call", domain: "call" },
];

const VIEW_FEATURES = [
  { dir: "packages/client/view", domain: "chat" },
  { dir: "packages/client/view", domain: "call" },
];

function toRepoRel(filename) {
  return path.relative(repoRoot, filename).split(path.sep).join("/");
}

/**
 * Inline `laika` ESLint plugin enforcing filename conventions, Quartet/feature
 * directory completeness, workspace version alignment, and pure statechart specs.
 */
export const laikaPlugin = {
  meta: { name: "eslint-plugin-laika", version: "1.0.0" },
  rules: {
    "filename-convention": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Enforce self-contained <domain>.<role>.ts filenames and ban ambiguous generic basenames or .machine.gen.ts files.",
        },
        schema: [],
      },
      create(context) {
        return {
          Program(node) {
            const filename = context.filename;
            if (!filename || filename.startsWith("<")) return;
            const base = path.basename(filename);
            if (base.endsWith(".machine.gen.ts")) {
              context.report({
                node,
                message: `Generated file "${base}" is banned: statecharts use createStatechartMachine() in <domain>.machine.ts with zero codegen.`,
              });
              return;
            }
            if (AMBIGUOUS_GENERIC_BASENAMES.has(base)) {
              context.report({
                node,
                message: `Ambiguous generic filename "${base}" is banned: prefix with the domain (<domain>.<role>.ts, e.g. chat.${base}, monitor.${base}).`,
              });
              return;
            }
            if (base.endsWith(".ts") && !KEBAB_CASE_TS_FILE.test(base)) {
              context.report({
                node,
                message: `Filename "${base}" must be lowercase kebab-case with dot-separated role suffixes (<domain>.<role>.ts).`,
              });
            }
          },
        };
      },
    },

    "directory-topology": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Enforce Statechart Quartet (<domain>.{machine,types,actions,effects}.ts), view feature (<domain>.{model,ui}.ts), and workspace version lock.",
        },
        schema: [],
      },
      create(context) {
        return {
          Program(node) {
            const filename = context.filename;
            if (!filename || filename.startsWith("<")) return;
            const rel = toRepoRel(filename);
            const dir = path.dirname(filename);

            for (const q of STATECHART_QUARTETS) {
              if (rel === `${q.dir}/${q.domain}.machine.ts`) {
                for (const role of ["machine", "types", "actions", "effects"]) {
                  const reqFile = `${q.domain}.${role}.ts`;
                  if (!fs.existsSync(path.join(dir, reqFile))) {
                    context.report({
                      node,
                      message: `Statechart directory "${q.dir}" is missing self-contained quartet file "${reqFile}".`,
                    });
                  }
                }
              }
            }

            for (const t of VIEW_FEATURES) {
              if (rel === `${t.dir}/${t.domain}.model.ts`) {
                for (const role of ["model", "ui"]) {
                  const reqFile = `${t.domain}.${role}.ts`;
                  if (!fs.existsSync(path.join(dir, reqFile))) {
                    context.report({
                      node,
                      message: `View directory "${t.dir}" is missing self-contained feature file "${reqFile}".`,
                    });
                  }
                }
              }
            }

            if (rel === "packages/client/client-core/app/app.machine.ts") {
              for (const relPkg of WORKSPACE_PACKAGE_JSONS) {
                const fullPkg = path.join(repoRoot, relPkg);
                if (!fs.existsSync(fullPkg)) continue;
                const pkg = JSON.parse(fs.readFileSync(fullPkg, "utf8"));
                const allDeps = {
                  ...(pkg.devDependencies ?? {}),
                  ...(pkg.dependencies ?? {}),
                };
                for (const [dep, expected] of Object.entries(CANONICAL_VERSIONS)) {
                  if (allDeps[dep] !== undefined && allDeps[dep] !== expected) {
                    context.report({
                      node,
                      message: `[version-lock] ${relPkg}: ${dep} must be pinned to "${expected}" (found "${allDeps[dep]}").`,
                    });
                  }
                }
                for (const dep of Object.keys(allDeps)) {
                  if (dep.startsWith("@xyflow/") || dep === "saxes") {
                    context.report({
                      node,
                      message: `[ui-deps] ${relPkg}: forbidden legacy dependency "${dep}".`,
                    });
                  }
                  const isReactDep =
                    dep === "react" ||
                    dep === "react-dom" ||
                    dep === "@types/react" ||
                    dep === "@types/react-dom" ||
                    dep === "@vitejs/plugin-react";
                  if (
                    isReactDep &&
                    !REACT_WORKSPACE_PACKAGE_JSONS.has(relPkg)
                  ) {
                    context.report({
                      node,
                      message: `[ui-deps] ${relPkg}: "${dep}" is only allowed in ${[...REACT_WORKSPACE_PACKAGE_JSONS].join(", ")} (React renders the web client only).`,
                    });
                  }
                }
              }
            }
          },
        };
      },
    },

    "xstate-effect-host": {
      meta: {
        type: "problem",
        docs: {
          description:
            'Require XState actor host modules to integrate with Effect via "@xstate/effect".',
        },
        schema: [],
      },
      create(context) {
        let hasXstateEffect = false;
        return {
          ImportDeclaration(node) {
            if (node.source.value === "@xstate/effect") {
              hasXstateEffect = true;
            }
          },
          "Program:exit"(node) {
            if (!hasXstateEffect) {
              context.report({
                node,
                message:
                  'XState actor host must integrate with Effect via "@xstate/effect" (createEffectActor).',
              });
            }
          },
        };
      },
    },

    "effect-io-requires-effect": {
      meta: {
        type: "problem",
        docs: {
          description: 'Require Effect I/O modules to import from "effect".',
        },
        schema: [],
      },
      create(context) {
        let hasEffectImport = false;
        return {
          ImportDeclaration(node) {
            if (
              node.source.value === "effect" ||
              String(node.source.value).startsWith("effect/")
            ) {
              hasEffectImport = true;
            }
          },
          "Program:exit"(node) {
            if (!hasEffectImport) {
              context.report({
                node,
                message: 'Effect I/O module must import from "effect".',
              });
            }
          },
        };
      },
    },

    "pure-statechart-spec": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Ensure *MachineSpec objects in *.machine.ts are 100% pure serializable statechart data (no inline functions).",
        },
        schema: [],
      },
      create(context) {
        return {
          "VariableDeclarator[id.name=/MachineSpec$/] :matches(ArrowFunctionExpression, FunctionExpression)"(
            node,
          ) {
            context.report({
              node,
              message:
                "Statechart *MachineSpec must be pure serializable data; move executable functions to <domain>.actions.ts or <domain>.effects.ts.",
            });
          },
        };
      },
    },
  },
};

export default [
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "packages/client-mobile/ios/**",
      "packages/robot/**",
      "packages/client-macos/**",
    ],
  },

  // Base TypeScript parser, Effect barrel guard & Laika filename/topology rules across active packages
  {
    files: [
      "packages/server/core.main.ts",
      "packages/server/tui.ts",
      "packages/server/core/**/*.ts",
      "packages/server/tests/**/*.ts",
      "packages/server/gate/**/*.ts",
      "packages/server/actions/**/*.ts",
      "packages/server/events/**/*.ts",
      "packages/server/projections/**/*.ts",
      "packages/server/runtime/**/*.ts",
      "packages/server/plugins/**/*.ts",
      "packages/server/http/**/*.ts",
      "packages/server/threads/**/*.ts",
      "packages/server/calls/**/*.ts",
      "packages/client/client-core/**/*.ts",
      "packages/client/view/**/*.ts",
      "packages/client/react/**/*.ts",
      "packages/shared/statecharts/**/*.ts",
      "packages/client-web/src/**/*.ts",
      "packages/client-mobile/src/**/*.ts",
      "packages/client-mobile/scripts/**/*.ts",
    ],
    languageOptions: {
      parser: tseslint.parser,
      ecmaVersion: "latest",
      sourceType: "module",
    },
    linterOptions: {
      reportUnusedDisableDirectives: "off",
    },
    plugins: {
      "@typescript-eslint": tseslint.plugin,
      effect: effectPlugin,
      laika: laikaPlugin,
    },
    rules: {
      "laika/filename-convention": "error",
      "laika/directory-topology": "error",
      "effect/no-import-from-barrel-package": "error",
    },
  },

  // Backend Effect.run* & raw throw guardrails
  {
    files: [
      "packages/server/core.main.ts",
      "packages/server/gate/**/*.ts",
      "packages/server/actions/**/*.ts",
      "packages/server/events/**/*.ts",
      "packages/server/projections/**/*.ts",
      "packages/server/runtime/**/*.ts",
      "packages/server/plugins/**/*.ts",
      "packages/server/http/**/*.ts",
      "packages/server/threads/**/*.ts",
      "packages/server/calls/**/*.ts",
    ],
    rules: {
      "no-restricted-syntax": ["error", RESTRICT_EFFECT_RUN, RESTRICT_THROW],
    },
  },
  {
    files: [
      "packages/server/core.main.ts",
      "packages/server/plugins/plugins.registry.ts",
      "packages/server/plugins/plugins.cron.ts",
      "packages/server/plugins/schedules.service.ts",
      "packages/server/plugins/make-plugin.ts",
      "packages/server/core/agent.tool.ts",
      "packages/server/tui.ts",
      "packages/server/**/*.test.ts",
      "packages/server/tests/**",
    ],
    rules: {
      "no-restricted-syntax": "off",
    },
  },

  // 1. Pillar 1 — Pure State Management (`*.actions.ts`, `*.machine.ts`, `*.model.ts`)
  {
    files: [
      "packages/server/gate/gate.actions.ts",
      "packages/server/gate/gate.machine.ts",
      "packages/server/actions/actions.actions.ts",
      "packages/server/actions/actions.machine.ts",
      "packages/client/client-core/app/app.actions.ts",
      "packages/client/client-core/app/app.machine.ts",
      "packages/client/client-core/call/call.actions.ts",
      "packages/client/client-core/call/call.machine.ts",
      "packages/client/client-core/journey/journey.machine.ts",
      "packages/client/view/chat.model.ts",
      "packages/client/view/call.model.ts",
    ],
    rules: {
      "laika/pure-statechart-spec": "error",
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "react",
              message:
                "Forbidden in pure state module: React only renders (chat.react-binding.ts, packages/client/react/, client-web).",
            },
            {
              name: "react-dom",
              message:
                "Forbidden in pure state module: React only renders (chat.react-binding.ts, packages/client/react/, client-web).",
            },
          ],
          patterns: [
            {
              group: ["@xyflow/*"],
              message:
                "Forbidden in pure state module: legacy UI libraries are banned.",
            },
            {
              group: ["*scxml*"],
              message:
                "Forbidden in pure state module: legacy scxml module is banned (use @laika/shared/statecharts/*).",
            },
            {
              group: [
                "react-dom/*",
                "./*.ui",
                "./*.react-binding",
                "./*.ios-binding",
                "./*.ios-native-binding",
                "./ui",
                "./react-binding",
                "./ios-native-binding",
                "../react/*",
              ],
              message:
                "Forbidden in pure state module: cannot import UI view/binding module.",
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.name='fetch']",
          message:
            "Forbidden in pure state module: raw fetch() belongs in Effect *.effects.ts / *.commands.ts.",
        },
        {
          selector: "CallExpression[callee.name='setTimeout']",
          message:
            "Forbidden in pure state module: raw setTimeout() belongs in Effect or statechart delayed send.",
        },
        {
          selector: "CallExpression[callee.name='setInterval']",
          message:
            "Forbidden in pure state module: raw setInterval() belongs in Effect subscriptions.",
        },
        {
          selector:
            "CallExpression[callee.object.name='Effect'][callee.property.name=/^run(Fork|Promise|Sync)$/]",
          message:
            "Forbidden in pure state module: Effect.run* execution is banned inside pure state reducers.",
        },
      ],
    },
  },

  // XState Actor Host modules must wire through `@xstate/effect`
  {
    files: [
      "packages/client/client-core/app-machine.ts",
      "packages/client/client-core/call-machine.ts",
      "packages/server/gate/gate.service.ts",
      "packages/server/actions/actions.service.ts",
    ],
    rules: {
      "laika/xstate-effect-host": "error",
    },
  },

  // 2. Pillar 2 — Rendering. The shared view and the iOS side are
  // platform-agnostic: no React. React draws the web only.
  {
    files: [
      "packages/client/view/chat.ui.ts",
      "packages/client/view/call.ui.ts",
      "packages/client/view/call-figure.shapes.ts",
      "packages/client/view/chat.ios-binding.ts",
      "packages/client/view/call.ios-binding.ts",
      "packages/client-mobile/src/mobile.app.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "react",
              message:
                "Forbidden in the platform-agnostic view / iOS modules: React renders the web only (chat.react-binding.ts, packages/client/react/, client-web).",
            },
            {
              name: "react-dom",
              message:
                "Forbidden in the platform-agnostic view / iOS modules: React renders the web only (chat.react-binding.ts, packages/client/react/, client-web).",
            },
            {
              name: "@xyflow/react",
              message: "Forbidden legacy import in UI module.",
            },
          ],
          patterns: [
            {
              group: ["react-dom/*", "@xyflow/*", "*scxml*"],
              message: "Forbidden import in platform-agnostic UI module.",
            },
          ],
        },
      ],
    },
  },

  // The React binding and its glue in @laika/client stay renderer-agnostic:
  // React, but no react-dom (that is the web host's, in client-web).
  {
    files: [
      "packages/client/view/chat.react-binding.ts",
      "packages/client/view/call.react-binding.ts",
      "packages/client/react/**/*.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "react-dom",
              message:
                "Forbidden in @laika/client's React glue: mounting with react-dom belongs in packages/client-web.",
            },
          ],
          patterns: [
            {
              group: ["react-dom/*", "@xyflow/*", "*scxml*"],
              message:
                "Forbidden in @laika/client's React glue: mounting with react-dom belongs in packages/client-web.",
            },
          ],
        },
      ],
    },
  },

  // Pure view modules (`*.ui.ts`, `*-binding.ts`) cannot execute side effects
  {
    files: [
      "packages/client/view/chat.ui.ts",
      "packages/client/view/call.ui.ts",
      "packages/client/view/chat.react-binding.ts",
      "packages/client/view/chat.ios-binding.ts",
      "packages/client/view/call-figure.shapes.ts",
      "packages/client/view/call.react-binding.ts",
      "packages/client/view/call.ios-binding.ts",
    ],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.name='fetch']",
          message:
            "Forbidden side effect in pure UI view: raw fetch() belongs in an Effect Command.",
        },
        {
          selector: "CallExpression[callee.name='setTimeout']",
          message:
            "Forbidden side effect in pure UI view: raw setTimeout() belongs in an Effect Subscription/Command.",
        },
        {
          selector: "CallExpression[callee.name='setInterval']",
          message:
            "Forbidden side effect in pure UI view: raw setInterval() belongs in an Effect Subscription.",
        },
        {
          selector: "NewExpression[callee.name='EventSource']",
          message:
            "Forbidden side effect in pure UI view: raw EventSource belongs in an Effect Subscription.",
        },
        {
          selector:
            "CallExpression[callee.object.name='Effect'][callee.property.name=/^run(Fork|Promise|Sync)$/]",
          message:
            "Forbidden side effect in pure UI view: Effect.run* execution is banned in views.",
        },
        {
          selector: "CallExpression[callee.name='createEffectActor']",
          message:
            "Forbidden side effect in pure UI view: createEffectActor belongs in runtime/subscription modules.",
        },
      ],
    },
  },

  // 3. Pillar 3 — Effect Side-Effect Modules (`*.effects.ts`, `*.service.ts`, `*.layer.ts`)
  {
    files: [
      "packages/server/gate/gate.effects.ts",
      "packages/server/actions/actions.effects.ts",
      "packages/client/client-core/app/app.effects.ts",
      "packages/client/client-core/services/local-database.service.ts",
      "packages/client/client-core/services/server-events.service.ts",
      "packages/client/client-core/services/client.layer.ts",
      "packages/client/client-core/call/call.effects.ts",
      "packages/client/client-core/services/call-audio.service.ts",
      "packages/client/client-core/services/call-server.service.ts",
      "packages/client/client-core/services/call.layer.ts",
      "packages/client/client-core/services/call-session.ts",
      "packages/client-web/src/call/web-call-audio.layer.ts",
      "packages/client-mobile/src/platform/ios.call-audio.ts",
    ],
    rules: {
      "laika/effect-io-requires-effect": "error",
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "react",
              message:
                "Forbidden UI coupling in Effect I/O module: cannot import React.",
            },
            {
              name: "react-dom",
              message:
                "Forbidden UI coupling in Effect I/O module: cannot import React.",
            },
          ],
          patterns: [
            {
              group: [
                "react-dom/*",
                "./*.ui",
                "./*.react-binding",
                "./*.ios-binding",
                "./*.ios-native-binding",
                "./ui",
                "./react-binding",
                "./ios-native-binding",
                "../react/*",
                "../../react/*",
              ],
              message:
                "Forbidden UI coupling in Effect I/O module: cannot import UI view module.",
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.object.name='document'][callee.property.name='createElement']",
          message:
            "Forbidden UI coupling in Effect I/O module: DOM manipulation belongs in UI modules.",
        },
      ],
    },
  },

  // 4. Clean HTTP mounts (no legacy /storybook mounts)
  {
    files: ["packages/server/http/http.mounts.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "Identifier[name=/^(storybook)$/]",
          message:
            "packages/server/http/http.mounts.ts must not contain legacy /storybook mounts.",
        },
      ],
    },
  },
];
