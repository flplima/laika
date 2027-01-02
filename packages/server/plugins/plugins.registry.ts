import * as path from "node:path";
import { Context, Deferred, Effect, Layer } from "effect";
import { AppConfig } from "../runtime/runtime.config";
import { CLIENT_EMITTABLE, globalEventRegistry } from "@laika/shared/events";
import { Agent } from "../core/agent.service";
import { LanguageModel, LanguageModels } from "../core/language-model.service";
import { type HandlerScope, logModelRun, pickModel } from "./plugins.model";
import {
  Introspection,
  type SkillCatalogueEntry,
} from "../core/introspection.service";
import type { AgentTool } from "../core/agent.tool";
import { Bash } from "../core/bash.service";
import { Browser } from "../core/browser.service";
import { Mcp } from "../core/mcp.service";
import { Memory } from "../core/memory.service";
import { Assets } from "../core/assets.service";
import { SecretInbox } from "../core/secret-inbox.service";
import { Http } from "../core/http.service";
import { Thinking } from "../core/thinking.service";
import { ThreadsHandle } from "../threads/threads.handle";
import { CallInvites } from "../calls/calls.invites.service";
import { CallInviteError } from "../runtime/runtime.errors";
import { Events } from "../events/events.service";
import { EventLog } from "../events/events.log";
import { MessagesRead } from "../projections/messages.read";
import {
  makeLogger,
  type HandlerContextBase,
  type CmdCtx,
  type EvtCtx,
  type MsgCtx,
  type SchedCtx,
  type SkillTool,
  type PluginRoute,
  type RequestObserver,
  type ThreadOutcome,
} from "./plugins.context";
import { SkillStorage } from "./storage.service";
import type { Skill } from "./make-plugin";
import type {
  CommandTrigger,
  EventTrigger,
  MessageTrigger,
  ScheduleTrigger,
  Trigger,
} from "./triggers";
import { discoverAll } from "./plugins.loader";
import {
  bindOwnTools,
  collectRegisteredTools,
  isSharedTool,
  pinnedToolsFor,
} from "./plugin-tools";
import { bindPluginTool, markActionTarget, mcpToolPolicy } from "./plugin-tool.binding";
import { collectSidebarProviders } from "./plugin-sidebar";
import { collectCallModes, resolveInviteMode } from "./plugins.call";
import type { SkillDoc } from "./plugin-docs";
import { splitPluginDirs } from "./plugins.watcher";
import { Classifier, cosine } from "../core/classifier.service";
import { MessageCreatedEvent } from "@laika/shared/events";
import type { ProjectedMessage } from "@laika/shared/message.class";
import { asksSomething, type MessagePrompt } from "@laika/shared/message.prompt";

export interface SkillEntry {
  readonly skill: string;
  readonly handler: string;
  readonly trigger: Trigger;
  /** Stable id used as classifier intent + dispatch key, e.g. `english.translate`. */
  readonly id: string;
  /** The skill's optional composer emoji (`makeSkill(..., { emoji })`). */
  readonly emoji?: string;
  /** Capabilities a server needs to run it (`registerPlugin(..., { requires })`). */
  readonly requires?: ReadonlyArray<string>;
}

/**
 * Per-invocation runtime the bridge uses to run capability Effects on a fiber
 * that inherits the dispatching subscriber's `FiberRefs` snapshot — including
 * `CausationRef`. Capture it *inside* the subscriber handler (after
 * `Effect.locally(CausationRef, event.id)`), then pass to `buildXxxContext`.
 */
export type SkillRuntime = Context.Context<never>;

/** Coerce an MCP tool name into a provider-accepted identifier. */
/**
 * The question fields of a `ctx.reply` message. An explicit `prompt` rides as
 * itself and also as `actions` + `answerTimeoutMs`, for clients that read only
 * those; plain `actions` stay as they were (the loose preset). Either way the
 * message names the plugin that asked, so only that plugin's failure cancels it.
 */
const replyPromptFields = (
  opts: { actions?: string[]; answerTimeoutMs?: number; prompt?: MessagePrompt },
  plugin: string,
): { actions?: string[]; answerTimeoutMs?: number; prompt?: MessagePrompt; askedBy?: string } => {
  if (opts.prompt && asksSomething(opts.prompt)) {
    return {
      actions: opts.prompt.buttons.map((b) => b.label),
      answerTimeoutMs: opts.prompt.timeoutMs,
      prompt: opts.prompt,
      askedBy: plugin,
    };
  }
  if (!opts.actions || opts.actions.length === 0) return {};
  return {
    actions: opts.actions,
    ...(typeof opts.answerTimeoutMs === "number" ? { answerTimeoutMs: opts.answerTimeoutMs } : {}),
    askedBy: plugin,
  };
};

const sanitizeToolName = (name: string): string => {
  let safe = name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  if (!/^[a-zA-Z_]/.test(safe)) safe = `t_${safe}`.slice(0, 64);
  return safe;
};

const registerSkillEvents = (skill: Skill): void => {
  if (skill.events) {
    globalEventRegistry.registerMany(skill.events);
  }
  if (skill.clientEmittable) {
    for (const cls of skill.clientEmittable) {
      CLIENT_EMITTABLE.add(cls.type);
    }
  }
};

const buildEntries = (skills: ReadonlyArray<Skill>): SkillEntry[] => {
  const entries: SkillEntry[] = [];
  for (const skill of skills) {
    registerSkillEvents(skill);
    for (const [handlerName, trigger] of Object.entries(skill.handlers)) {
      entries.push({
        skill: skill.name,
        handler: handlerName,
        trigger,
        id: `${skill.name}.${handlerName}`,
        ...(skill.emoji ? { emoji: skill.emoji } : {}),
        ...(skill.requires?.length ? { requires: skill.requires } : {}),
      });
    }
  }
  return entries;
};

const makeSkillRegistry = Effect.gen(function* () {
      const skillsDir = yield* AppConfig.skillsDir;
      const ai = yield* LanguageModel;
      const models = yield* LanguageModels;
      const agent = yield* Agent;
      const introspection = yield* Introspection;
      const mcp = yield* Mcp;
      const bash = yield* Bash;
      const browser = yield* Browser;
      const http = yield* Http;
      const secretInbox = yield* SecretInbox;
      const events = yield* Events;
      const eventLog = yield* EventLog;
      const thinking = yield* Thinking;
      const reads = yield* MessagesRead;
      const storage = yield* SkillStorage;
      const memory = yield* Memory;
      const assets = yield* Assets;
      const classifier = yield* Classifier;
      // Late-bound: Threads depends on this registry, so it can't be yielded
      // here; it fills this handle at boot (see threads/threads.handle.ts).
      const threadsHandle = yield* ThreadsHandle;
      const callInvites = yield* CallInvites;

      const pluginDirs = splitPluginDirs(yield* AppConfig.userPluginDir);
      const userSkillDirs = splitPluginDirs(yield* AppConfig.userSkillDirs);
      const remoteHost = (yield* AppConfig.skillRemoteHost).trim();
      const remoteSkills = (yield* AppConfig.skillRemoteSkills)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const capabilities = yield* AppConfig.capabilities;
      const { skills, docs } = yield* Effect.promise(() =>
        discoverAll(
          [path.resolve(process.cwd(), skillsDir), ...pluginDirs],
          userSkillDirs,
          remoteHost && remoteSkills.length > 0
            ? { host: remoteHost, skills: remoteSkills }
            : undefined,
          capabilities,
        ),
      );
      const entries = buildEntries(skills);

      // Flattened, serializable catalogue of every skill handler, handed to the
      // introspection tools so the Agent can answer "what skills do you have?".
      const docByName = new Map(docs.map((d) => [d.name, d]));
      const descBySkill = new Map(
        skills.map((s) => [
          s.name,
          s.description ?? docByName.get(s.name)?.description,
        ]),
      );
      const skillCatalogue: SkillCatalogueEntry[] = entries.map((e) => ({
        skill: e.skill,
        handler: e.handler,
        id: e.id,
        kind: e.trigger.kind,
        description: descBySkill.get(e.skill),
        examples: e.trigger.kind === "message" ? e.trigger.examples : undefined,
        command: e.trigger.kind === "command" ? e.trigger.command : undefined,
      }));

      // Per-skill remote MCP servers (HTTP transport). Resolved lazily by the
      // `mcp` capability when a handler calls `ctx.mcp.connect()`.
      const mcpServersBySkill = new Map<string, ReadonlyArray<string>>();
      for (const skill of skills) {
        if (skill.mcpServers?.length) {
          mcpServersBySkill.set(skill.name, skill.mcpServers);
        }
        for (const [serverUrl, envName] of Object.entries(skill.mcpTokenEnv ?? {})) {
          mcp.useTokenEnv(serverUrl, envName);
        }
      }

      // HTTP routes and request observers declared by plugins. The first
      // plugin to claim a method + path keeps it, like a shadowed plugin name.
      const routes = new Map<string, { skill: string; route: PluginRoute }>();
      for (const skill of skills) {
        for (const route of skill.routes ?? []) {
          const key = `${route.method} ${route.path}`;
          const taken = routes.get(key);
          if (taken) {
            yield* Effect.logWarning(
              `SkillRegistry: ${skill.name} route ${key} ignored, ${taken.skill} already serves it`,
            );
            continue;
          }
          routes.set(key, { skill: skill.name, route });
        }
      }
      const requestObservers: Array<{ skill: string; observe: RequestObserver }> =
        skills.flatMap((s) => (s.onRequest ? [{ skill: s.name, observe: s.onRequest }] : []));
      const findRoute = (method: string, pathname: string) =>
        routes.get(`${method.toUpperCase()} ${pathname}`);
      const observeRequest = (headers: Readonly<Record<string, string>>): void => {
        for (const { skill, observe } of requestObservers) {
          try {
            observe(headers);
          } catch (err) {
            console.warn(`[WARN] skill=${skill} onRequest threw: ${String(err)}`);
          }
        }
      };

      // Tools plugins register, by id; the shared ones go to the main agent
      // and her threads (./plugin-tools). None when this server lacks their
      // plugin's `requires`.
      const registered = collectRegisteredTools(skills, capabilities);
      for (const note of registered.notes) {
        yield* Effect.log(`SkillRegistry: ${note}`);
      }
      const registeredTools = registered.tools;
      const pluginTools = registeredTools.filter(isSharedTool);
      const toolsBySkill = new Map(skills.map((s) => [s.name, s.tools ?? []]));

      // Kinds of live voice call; see ./plugins.call. One that lists a tool
      // able to write is refused here, now that every plugin has loaded.
      const calls = collectCallModes(skills, capabilities);
      for (const error of calls.errors) {
        yield* Effect.logError(`SkillRegistry: ${error}`);
      }
      for (const note of calls.notes) {
        yield* Effect.log(`SkillRegistry: ${note}`);
      }
      const callModes = calls.modes;

      // Drawer panels plugins add; see ./plugin-sidebar.
      const sidebar = collectSidebarProviders(skills, capabilities);
      for (const note of sidebar.notes) {
        yield* Effect.log(`SkillRegistry: ${note}`);
      }
      const sidebarProviders = sidebar.providers;

      yield* Effect.log(
        `SkillRegistry: loaded ${skills.length} skills, ${entries.length} handlers, ` +
          `${pluginTools.length} shared tools, ${callModes.length} call modes, ` +
          `${docs.length} SKILL.md (${docs.filter((d) => !d.available).length} unavailable)`,
      );

      // The load-bearing fix: run each capability with the CAPTURED context
      // (`Effect.provideContext`) so the new fiber inherits it — including
      // `CausationRef` set by the dispatching subscriber. With plain
      // `Effect.runPromise(...)`, skill-emitted events lost their causation
      // chain (the bug this whole refactor was about).
      const buildBaseContext = (
        skillName: string,
        runtime: SkillRuntime,
        scope: HandlerScope = {},
      ): HandlerContextBase => {
        const who = scope.handler ? `${skillName}.${scope.handler}` : skillName;
        const run = <A, E>(eff: Effect.Effect<A, E>): Promise<A> =>
          Effect.runPromise(Effect.provideContext(eff, runtime));
        const ctx: HandlerContextBase = {
          ai: {
            // Any AI op shows the default "Thinking..." status first (unless a
            // skill already set custom text via `thinking(...)`).
            generateText: (prompt, options) => {
              const { model: choice, ...rest } = options ?? {};
              const pick = pickModel(models, choice, scope);
              return run(
                thinking.begin().pipe(
                  Effect.andThen(
                    pick.languageModel.generateText(prompt, {
                      ...rest,
                      ...(pick.modelId ? { model: pick.modelId } : {}),
                    }),
                  ),
                  // generateText reports no usage, so the line has no tokens.
                  Effect.tap(() => logModelRun(pick, who)),
                ),
              );
            },
            analyzeFile: (bytes, prompt, opts) =>
              run(
                thinking
                  .begin()
                  .pipe(Effect.andThen(ai.analyzeFile(bytes, prompt, opts))),
              ),
          },
          bash: {
            run: (command, opts) => run(bash.run(command, opts)),
          },
          browser: {
            // One isolated, auto-closed page per call. Surfaces the default
            // "Thinking…" status first, like the other AI-backed capabilities.
            open: (fn) =>
              run(thinking.begin().pipe(Effect.andThen(browser.open(fn)))),
          },
          http: {
            fetchText: (url, opts) => run(http.fetchText(url, opts)),
            fetchBuffer: (url, opts) => run(http.fetchBuffer(url, opts)),
            fetchJson: (url, opts) => run(http.fetchJson(url, opts)),
            fetchPdfText: (url, opts) => run(http.fetchPdfText(url, opts)),
            extractTextFromHtml: (html) => http.extractTextFromHtml(html),
            extractTextFromPdf: (buf, opts) =>
              run(http.extractTextFromPdf(buf, opts)),
            isEncryptedPdf: (buf) => http.isEncryptedPdf(buf),
            extractLinks: (html, opts) => http.extractLinks(html, opts),
          },
          eventLog: {
            getById: (id) => run(eventLog.getById(id)),
          },
          secret: {
            consume: (messageId) => run(secretInbox.consume(messageId)),
          },
          memory: {
            remember: (content, opts) => run(memory.remember(content, opts)),
            recall: (query, opts) => run(memory.recall(query, opts)),
            list: (limit) => run(memory.list(limit)),
            forget: (id) => run(memory.forget(id)),
          },
          agent: {
            run: (skillOpts) => {
              // A `never` tool is offered to no model; the rest are
              // gated when called (./plugin-tool.binding).
              const agentTools: AgentTool[] = skillOpts.tools
                .filter((t) => t.policy !== "never")
                .map((t) => bindPluginTool(skillName, t));
              const userOnStep = skillOpts.onStep;
              // An answer for the chat shows while it is written; one that
              // code reads (`brief: false`) does not.
              const shown = skillOpts.brief !== false && skillOpts.stream !== false;
              // An agent that answers in the chat gets the pinned tools other
              // plugins share (a picture, say), beside the ones it was given.
              const pinned = shown
                ? pinnedToolsFor(skillName, agentTools, pluginTools, (plugin) =>
                    buildBaseContext(plugin, runtime),
                  )
                : [];
              const pick = pickModel(models, skillOpts.model, scope);
              return run(
                Effect.gen(function* () {
                  yield* thinking.begin();
                  const draft = shown ? yield* thinking.writer : null;
                  return yield* agent
                    .run({
                      goal: skillOpts.goal,
                      tools: [...agentTools, ...pinned],
                      system: skillOpts.system,
                      maxSteps: skillOpts.maxSteps,
                      timeoutMs: skillOpts.timeoutMs,
                      ...(pick.modelId ? { model: pick.modelId } : {}),
                      languageModel: pick.languageModel,
                      brief: skillOpts.brief,
                      onStep: userOnStep
                        ? (step) => Effect.sync(() => userOnStep(step))
                        : undefined,
                      ...(draft ? { onText: draft.push } : {}),
                    })
                    .pipe(
                      Effect.tap((result) =>
                        logModelRun(pick, who, result.usage),
                      ),
                      Effect.ensuring(draft ? draft.close : Effect.void),
                    );
                }),
              );
            },
          },
          introspection: {
            // Wrap the Effect-based introspection tools into Promise-based
            // SkillTools, running each on the skill runtime (same bridge the
            // `agent`/`mcp` capabilities use). The skill catalogue is captured
            // here so the registry — not the Introspection service — owns it,
            // avoiding a layering cycle.
            tools: (): SkillTool[] =>
              introspection.makeTools(skillCatalogue).map((t) => ({
                name: t.name,
                description: t.description,
                parameters: t.parameters,
                // They read the catalogue and the log, nothing else.
                readOnly: true,
                execute: (args) => run(t.execute(args)),
              })),
          },
          mcp: {
            connect: async (urls, opts) => {
              const servers = urls ?? mcpServersBySkill.get(skillName) ?? [];
              const tools: SkillTool[] = [];
              for (const serverUrl of servers) {
                const outcome = await run(mcp.connect(serverUrl));
                if (outcome.status === "auth_required") {
                  return {
                    status: "auth_required",
                    authorizeUrl: outcome.authorizeUrl,
                    serverUrl,
                  };
                }
                for (const spec of outcome.tools) {
                  // Keep the MCP tool's real name for the call; expose a
                  // provider-safe name to the model (Anthropic/OpenAI/Gemini all
                  // accept [a-zA-Z0-9_-], must start with a letter/underscore).
                  const safeName = sanitizeToolName(spec.name);
                  // Its policy: what the plugin says for it, else `free`
                  // when the server marks it read-only, else the default.
                  // Parkable: an `ask` call runs again through the same
                  // server and tool.
                  tools.push(
                    markActionTarget(
                      {
                        name: safeName,
                        description: spec.description,
                        inputSchemaJSON: spec.inputSchemaJSON,
                        ...mcpToolPolicy(spec, opts?.policy),
                        execute: (args) =>
                          run(mcp.callTool(serverUrl, spec.name, args)),
                      },
                      { kind: "mcp", serverUrl, name: spec.name },
                    ),
                  );
                }
              }
              return { status: "ready", tools };
            },
          },
          threads: {
            spawn: (opts) =>
              run(
                Deferred.await(threadsHandle.ready).pipe(
                  Effect.flatMap((t) =>
                    t.spawn({ ...opts, parentId: `skill:${skillName}` }),
                  ),
                ),
              ),
            wait: (threadId) =>
              run(
                Deferred.await(threadsHandle.ready).pipe(
                  Effect.flatMap((t) => t.wait(threadId)),
                  Effect.map((v) => ({
                    threadId: v.id,
                    state: v.state as ThreadOutcome["state"],
                    ...(v.answer !== undefined ? { answer: v.answer } : {}),
                    ...(v.stopReason ? { stopReason: v.stopReason } : {}),
                    ...(v.error ? { error: v.error } : {}),
                  })),
                ),
              ),
            cancel: (threadId) =>
              run(
                Deferred.await(threadsHandle.ready).pipe(
                  Effect.flatMap((t) => t.cancel(threadId)),
                ),
              ),
          },
          call: {
            invite: (mode, options) => {
              // Only the plugin's own modes, and only those this server offers.
              const resolved = resolveInviteMode(skillName, mode, callModes);
              return "error" in resolved
                ? run(Effect.fail(new CallInviteError({ message: resolved.error })))
                : run(callInvites.invite(resolved, options));
            },
          },
          assets: {
            store: (bytes, opts) => run(assets.store(bytes, opts)),
            storeMarkdown: (content, filename) =>
              run(assets.storeMarkdown(content, filename)),
            read: (name) => run(assets.read(name)),
          },
          reply: (content, opts = {}) =>
            run(
              events
                .emit({
                  type: MessageCreatedEvent.type,
                  data: {
                    content,
                    role: "assistant" as const,
                    type: opts.type ?? "text",
                    metadata: opts.metadata ?? null,
                    ...replyPromptFields(opts, skillName),
                    ...(opts.attachments && opts.attachments.length > 0
                      ? { attachments: opts.attachments }
                      : {}),
                  },
                })
                .pipe(Effect.asVoid),
            ),
          emit: (event) =>
            run(
              events
                .emit({ type: event.type, data: event.data })
                .pipe(Effect.asVoid),
            ),
          thinking: (text) => run(thinking.set(text)),
          storage: storage.forSkill(skillName),
          logger: makeLogger(skillName),
          ownTools: () => bindOwnTools(skillName, toolsBySkill.get(skillName) ?? [], ctx, run),
        };
        return ctx;
      };

      const buildMsgContext = async (
        skillName: string,
        message: ProjectedMessage,
        runtime: SkillRuntime,
        /** Self-contained rewrite, when the classifier step produced one. */
        resolved?: string,
        scope?: HandlerScope,
      ): Promise<MsgCtx> => {
        const history = await Effect.runPromise(
          Effect.provideContext(reads.recent(20), runtime),
        );
        return {
          ...buildBaseContext(skillName, runtime, scope),
          message,
          history,
          resolved,
        };
      };

      const buildCmdContext = (
        skillName: string,
        message: ProjectedMessage,
        args: string,
        runtime: SkillRuntime,
      ): Promise<CmdCtx> =>
        Promise.resolve({
          ...buildBaseContext(skillName, runtime),
          message,
          args,
        });

      const buildEvtContext = <D>(
        skillName: string,
        event: EvtCtx<D>["event"],
        runtime: SkillRuntime,
      ): EvtCtx<D> => ({
        ...buildBaseContext(skillName, runtime),
        event,
      });

      const buildSchedContext = (
        skillName: string,
        firedAt: Date,
        runtime: SkillRuntime,
        scope?: HandlerScope,
      ): SchedCtx => ({
        ...buildBaseContext(skillName, runtime, scope),
        firedAt,
      });

      const messageEntries = entries.filter(
        (e): e is SkillEntry & { trigger: MessageTrigger } =>
          e.trigger.kind === "message",
      );
      const commandEntries = entries.filter(
        (e): e is SkillEntry & { trigger: CommandTrigger } =>
          e.trigger.kind === "command",
      );
      const eventEntries = entries.filter(
        (e): e is SkillEntry & { trigger: EventTrigger } =>
          e.trigger.kind === "event",
      );
      const scheduleEntries = entries.filter(
        (e): e is SkillEntry & { trigger: ScheduleTrigger } =>
          e.trigger.kind === "schedule",
      );

      // Available instruction skills, ranked against a text by MiniLM cosine
      // over their descriptions (embedded once, on first use). Unranked when
      // the model is down: the agent then sees them in discovery order.
      const availableDocs = docs.filter((d) => d.available);
      const docEmbeddings = new Map<string, number[]>();
      const rankDocs = (text: string): Effect.Effect<SkillDoc[]> =>
        Effect.gen(function* () {
          if (!classifier.available) return availableDocs;
          const query = yield* classifier.embed(text);
          const scored: Array<{ doc: SkillDoc; score: number }> = [];
          for (const doc of availableDocs) {
            let emb = docEmbeddings.get(doc.name);
            if (!emb) {
              emb = yield* classifier.embed(`${doc.name}: ${doc.description}`);
              docEmbeddings.set(doc.name, emb);
            }
            scored.push({ doc, score: cosine(query, emb) });
          }
          return scored.sort((a, b) => b.score - a.score).map((s) => s.doc);
        }).pipe(Effect.catch(() => Effect.succeed(availableDocs)));

      /** `rankDocs` for a Promise-land agent tool, on the caller's runtime. */
      const searchDocs =
        (runtime: SkillRuntime) =>
        (text: string): Promise<SkillDoc[]> =>
          Effect.runPromise(Effect.provideContext(rankDocs(text), runtime));

      const findById = (id: string): SkillEntry | undefined =>
        entries.find((e) => e.id === id);

      return {
        /** Instruction skills (SKILL.md), repo first; see ./skill-docs. */
        docs,
        rankDocs,
        searchDocs,
        /** Tools plugins share with the main agent and threads (./plugin-tools). */
        pluginTools,
        /**
         * Every tool a plugin registered, shared or its own, by id
         * (`<plugin>__<tool>`): to run a stored call by id.
         */
        registeredTools,
        /** Kinds of live voice call plugins define (./plugins.call). */
        callModes,
        /** Drawer panel providers, in plugin order (./plugin-sidebar). */
        sidebarProviders,
        entries,
        messageEntries,
        commandEntries,
        eventEntries,
        scheduleEntries,
        findById,
        findRoute,
        observeRequest,
        buildBaseContext,
        buildMsgContext,
        buildCmdContext,
        buildEvtContext,
        buildSchedContext,
      };
    });

export class SkillRegistry extends Context.Service<
  SkillRegistry,
  Effect.Success<typeof makeSkillRegistry>
>()("SkillRegistry") {
  static readonly Default = Layer.effect(SkillRegistry)(makeSkillRegistry);
}