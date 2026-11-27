import { Context, Effect, Layer, Schema } from "effect";
import { LanguageModel } from "./language-model.service";
import { DecisionModel } from "./decision-model.service";
import { Bash } from "./bash.service";
import { Browser } from "./browser.service";
import { Http } from "./http.service";
import { Classifier } from "./classifier.service";
import { Mcp } from "./mcp.service";
import { Agent } from "./agent.service";

/**
 * Self-knowledge service. Laika answers questions about *itself* — "what can you
 * do?", "how does the classifier work?", "what skills do you have?" — by handing
 * the Agent a small set of introspection tools instead of relying on hand-wavy
 * prompt text. Each backing service carries a `description` field (its own
 * explanation, in code rather than in comments); this service reads those live
 * and exposes them, the installed-skill catalogue, and the classifier's live
 * configuration as Agent tools.
 *
 * The skill catalogue is *injected* at tool-build time (`makeTools(catalogue)`)
 * by the {@link SkillRegistry} — that keeps this service free of a dependency on
 * the registry (which in turn depends on the handler context that exposes these
 * tools), so there's no layering cycle.
 */

/** A backend capability/service and its self-description. */
export interface ServiceInfo {
  readonly name: string;
  readonly description: string;
}

/** One installed skill handler, flattened for listing. */
export interface SkillCatalogueEntry {
  readonly skill: string;
  readonly handler: string;
  readonly id: string;
  /** "message" | "command" | "event" | "schedule". */
  readonly kind: string;
  /** The skill's own description, when it declared one via `makeSkill`. */
  readonly description?: string;
  /** Example phrases that train the classifier (message triggers). */
  readonly examples?: string[];
  /** The verb that triggers a command handler. */
  readonly command?: string;
}

/**
 * An Agent tool defined in Effect terms. The {@link SkillRegistry} wraps each
 * into a Promise-based `SkillTool` (running the Effect on the skill runtime)
 * before handing them to `agent.run`.
 */
export interface IntrospectionTool {
  readonly name: string;
  readonly description: string;
  readonly parameters?: Schema.Codec<any>;
  readonly execute: (args: unknown) => Effect.Effect<unknown>;
}

const OVERVIEW = `
Laika is a single-user personal assistant built on an event-sourced backend
(Effect-TS) with a small web chat client. Everything is an event in an
append-only log, which is the single source of truth.

How a message flows:
1. You send a message — the client appends a MessageCreatedEvent (role: "user").
2. The classifier embeds it and matches it against every skill's example
   phrases; the best match above a threshold emits an IntentionMatchedEvent
   (slash-commands skip the classifier and match by verb instead).
3. The skill dispatcher runs that skill's handler. Handlers can call the LLM,
   run an autonomous tool-using Agent, fetch the web, drive a browser, talk to
   MCP servers, serve their own HTTP routes, store data, and reply.
4. The handler's reply is appended as a MessageCreatedEvent (role: "assistant")
   and streamed back to the client over Server-Sent Events.
5. If nothing matches, an agent answers. It can open instruction skills
   (SKILL.md folders) and run their own scripts.

So "what Laika can do" is the set of installed skills; "what powers them" is the
set of backend capabilities/services.
`.trim();

const CLASSIFIER_HOW_IT_WORKS = `
Laika routes each message to a skill with a local intent classifier (no network
call). At startup every skill's example phrases are embedded with a MiniLM
sentence-transformer. For an incoming message it embeds the text and computes
cosine similarity against each skill's examples; the highest-scoring skill wins
if its score clears the threshold, otherwise the message is treated as "unknown"
and a conversational fallback answers. Slash-commands (e.g. "/forecast") bypass
the classifier and match by verb.
`.trim();

const makeIntrospection = Effect.gen(function* () {
      const ai = yield* LanguageModel;
      const decisions = yield* DecisionModel;
      const bash = yield* Bash;
      const browser = yield* Browser;
      const http = yield* Http;
      const classifier = yield* Classifier;
      const mcp = yield* Mcp;
      const agent = yield* Agent;

      const description =
        "Answers questions about Laika itself — its skills, its backend " +
        "capabilities/services, and how the classifier and event flow work — " +
        "by exposing them to the Agent as tools.";

      // Each capability/service describes itself via its `description` field.
      const services: ServiceInfo[] = [
        { name: "LanguageModel", description: ai.description },
        { name: "DecisionModel", description: decisions.description },
        { name: "Bash", description: bash.description },
        { name: "Browser", description: browser.description },
        { name: "Http", description: http.description },
        { name: "Classifier", description: classifier.description },
        { name: "Mcp", description: mcp.description },
        { name: "Agent", description: agent.description },
      ];

      const makeTools = (
        catalogue: ReadonlyArray<SkillCatalogueEntry>,
      ): IntrospectionTool[] => [
        {
          name: "laika_overview",
          description:
            "Explain at a high level what Laika is and how a user message " +
            "flows through it (classifier → skill → reply).",
          execute: () => Effect.succeed(OVERVIEW),
        },
        {
          name: "list_capabilities",
          description:
            "List the backend services/capabilities that power Laika's " +
            "skills, each with a short description.",
          execute: () => Effect.succeed(services),
        },
        {
          name: "list_skills",
          description:
            "List the installed skills and their handlers, with the example " +
            "phrases or command verbs that trigger each. Optionally filter by " +
            "skill name.",
          parameters: Schema.Struct({
            skill: Schema.optional(Schema.String),
          }),
          execute: (args) =>
            Effect.sync(() => {
              const filter = (
                args as { skill?: string } | undefined
              )?.skill?.toLowerCase();
              return filter
                ? catalogue.filter((c) => c.skill.toLowerCase() === filter)
                : catalogue;
            }),
        },
        {
          name: "explain_classifier",
          description:
            "Explain how Laika decides which skill handles a message, and " +
            "report the live similarity threshold and the trained intents.",
          execute: () =>
            Effect.gen(function* () {
              const intents = yield* classifier.ids();
              return {
                howItWorks: CLASSIFIER_HOW_IT_WORKS,
                model: "Xenova/all-MiniLM-L6-v2 (local sentence-transformer)",
                threshold: classifier.threshold,
                intentCount: intents.length,
                intents,
              };
            }),
        },
      ];

      return { description, overview: OVERVIEW, services, makeTools };
    });

export class Introspection extends Context.Service<
  Introspection,
  Effect.Success<typeof makeIntrospection>
>()("Introspection") {
  static readonly Default = Layer.effect(Introspection)(makeIntrospection).pipe(Layer.provide(Layer.mergeAll(LanguageModel.Default, DecisionModel.Default, Bash.Default, Browser.Default, Http.Default, Classifier.Default, Mcp.Default, Agent.Default)));
}