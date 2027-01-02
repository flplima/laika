import type { Redacted, Schema } from "effect";
import type { ProjectedMessage } from "@laika/shared/message.class";
import type { BaseEvent, BaseEventJSON, EventClass } from "@laika/shared/base-event.class";
import type { Attachment } from "@laika/shared/attachment";
import type { ToolPolicy } from "@laika/shared/events";
import type { MessagePrompt } from "@laika/shared/message.prompt";
import type { ModelAlias } from "../core/language-model.service";
import type {
  AgentResult,
  AgentStep,
  AgentStopReason,
} from "../core/agent.service";
import type { CallInviteOptions, CallInviteResult } from "../calls/calls.invites";
import type {
  MemoryRecord,
  RecalledMemory,
  RememberResult,
} from "../core/memory.service";

export type { AgentResult, AgentStep, AgentStopReason };
export type { MemoryRecord, RecalledMemory, RememberResult };
export type { CallInviteOptions, CallInviteResult };

/**
 * Sqlite-backed key/value store auto-namespaced per skill. Skills write JSON
 * blobs; values round-trip through `JSON.stringify`/`parse`. The shared DB
 * handle lives in {@link SkillStorage}; per-skill instances are minted via
 * `SkillStorage.forSkill(name)`.
 */
export interface KVStore {
  readonly get: <T = unknown>(key: string) => T | null;
  readonly set: (key: string, value: unknown) => void;
  readonly del: (key: string) => void;
  readonly keys: () => string[];
}

/** Lightweight logger interface — plugins don't depend on Effect's Logger. */
export interface PluginLogger {
  readonly debug: (msg: string, meta?: unknown) => void;
  readonly info: (msg: string, meta?: unknown) => void;
  readonly warn: (msg: string, meta?: unknown) => void;
  readonly error: (msg: string, meta?: unknown) => void;
}

export type SkillLogger = PluginLogger;

export const makeLogger = (skill: string): SkillLogger => {
  const fmt = (level: string, msg: string, meta?: unknown) =>
    `[${level}] skill=${skill} ${msg}${meta ? ` ${JSON.stringify(meta)}` : ""}`;
  return {
    debug: (m, meta) => console.debug(fmt("DEBUG", m, meta)),
    info: (m, meta) => console.log(fmt("INFO", m, meta)),
    warn: (m, meta) => console.warn(fmt("WARN", m, meta)),
    error: (m, meta) => console.error(fmt("ERROR", m, meta)),
  };
};

// ---------------------------------------------------------------------------
// Per-trigger context types — what a skill handler receives.
// ---------------------------------------------------------------------------

/**
 * Which model a call runs on: an alias (`fast`, `default`, `smart`, set by
 * `LANGUAGE_MODEL_FAST` and `LANGUAGE_MODEL_SMART`) or any other string, which is a model id of the
 * default vendor. The `string & {}` keeps the alias names in autocomplete.
 */
export type ModelChoice = ModelAlias | (string & {});

export interface AiCapability {
  /**
   * `options.model`: an alias runs on that alias's model; another string is a
   * model id of the default vendor. Unset: the handler's `model` (the option
   * of `onMessage` / `onSchedule`), else the default model.
   */
  generateText(
    prompt: string,
    options?: { stopChar?: string[]; model?: ModelChoice },
  ): Promise<string>;
  /**
   * Read a document or image and answer `prompt` about it. Backed by Gemini's
   * inline file input, so PDFs and photos of receipts work without a separate
   * OCR step. Rejects types Gemini can't read inline (e.g. .docx) rather than
   * failing opaquely — catch `LanguageModelError` and fall back to the text body.
   */
  analyzeFile(
    bytes: Uint8Array,
    prompt: string,
    opts: { mimeType: string; filename?: string; model?: string },
  ): Promise<string>;
}

export interface BashCapability {
  run(command: string, opts?: { timeoutMs?: number }): Promise<string>;
}

export interface HttpFetchOptions {
  init?: RequestInit;
  timeoutMs?: number;
}

export interface HttpExtractedLink {
  readonly href: string;
  readonly text: string;
}

export interface HttpExtractLinksOptions {
  match?: RegExp;
  baseUrl?: string;
  dedupe?: boolean;
}

export interface HttpCapability {
  fetchText(url: string, opts?: HttpFetchOptions): Promise<string>;
  fetchBuffer(url: string, opts?: HttpFetchOptions): Promise<Buffer>;
  fetchJson<T = unknown>(url: string, opts?: HttpFetchOptions): Promise<T>;
  fetchPdfText(url: string, opts?: HttpFetchOptions): Promise<string>;
  extractTextFromHtml(html: string): string;
  /**
   * Text out of a PDF. Pass `passwords` for encrypted files — they are tried in
   * order and the first that opens the document wins.
   */
  extractTextFromPdf(
    buf: Buffer,
    opts?: { passwords?: readonly string[] },
  ): Promise<string>;
  /** True when the PDF is encrypted, i.e. nothing reads it without a password. */
  isEncryptedPdf(buf: Buffer): boolean;
  extractLinks(
    html: string,
    opts?: HttpExtractLinksOptions,
  ): ReadonlyArray<HttpExtractedLink>;
}

/**
 * Skill-facing tool description. Mirrors `AgentTool` (in `core/agent.tool.ts`)
 * but uses Promise-returning `execute`, since skill code is written as async
 * functions. The agent bridge inside `skills.registry.ts` lifts each call to
 * an Effect.
 */
export interface PluginTool<A = any> {
  name: string;
  description: string;
  /**
   * effect/Schema for the tool's arguments. Optional when
   * {@link inputSchemaJSON} is provided instead (e.g. MCP-derived tools, whose
   * schema is raw JSON Schema rather than an effect/Schema).
   */
  parameters?: Schema.Codec<A>;
  /**
   * Raw JSON Schema for the tool's arguments. When set, the agent sends it to
   * the provider verbatim and passes per-call args through without decoding.
   */
  inputSchemaJSON?: Record<string, unknown>;
  execute: (args: A) => Promise<unknown>;
  /**
   * True when the tool only reads: it changes nothing, here or in any service
   * it talks to. A promise the plugin's author makes. Live voice calls
   * (`registerPlugin(..., { calls })`) are given read-only tools and no others.
   * A read-only tool runs without asking (its policy is `free`).
   */
  readOnly?: boolean;
  /**
   * What the tool may do without asking the user. `free`: it runs. `ask`: a
   * call does not run; the user gets a card with Approve and Deny, and it
   * runs once, with the same args, after Approve; "Always allow" on the card
   * approves it and lets every later call run at once (a rule the user can
   * remove in the app's Approvals). `always-ask`: as `ask`, with no "Always
   * allow", and no rule lets it run. `never`: it is not offered
   * to any model and a call is refused. Unset: `free` for a `readOnly` tool,
   * else the server's default (`LAIKA_TOOL_POLICY_DEFAULT`).
   */
  policy?: ToolPolicy;
  /** What an approval card calls the tool (default: its id). */
  title?: string;
  /**
   * What an approval card and the action log show of a call's args, when
   * they hold something not to be shown (a token, a password). The tool
   * still runs with the real args.
   */
  redact?: (args: A) => unknown;
}

export type SkillTool<A = any> = PluginTool<A>;

/**
 * A tool a plugin shares with Laika (`registerPlugin(..., { tools })`): the
 * main agent and her threads may call it, as `<plugin>__<name>`. Its
 * `execute` gets the plugin's own capabilities as a second argument (the
 * same ones a handler gets, minus the message). Return a value for the
 * agent; a thrown error becomes the tool's error result.
 */
export interface SharedPluginTool<A = any> extends Omit<PluginTool<A>, "execute"> {
  execute: (args: A, ctx: HandlerContextBase) => Promise<unknown>;
  /**
   * Always sent to the model as a tool of its own, even when the shared
   * tools are many enough to be found through `find_skills` and called
   * through `use_tool`, and offered to every plugin's own agent whose answer
   * is for the chat (`ctx.agent.run` without `brief: false`). For the few a
   * model should reach for unprompted.
   */
  pinned?: boolean;
  /**
   * Who may call it. `"shared"` (the default): the main agent, her threads
   * and call modes. `"plugin"`: only this plugin's own handlers, through
   * `ctx.ownTools()`. Either way it is registered as `<plugin>__<name>`.
   */
  visibility?: "shared" | "plugin";
}

/** Read access to the event log, for walking a causation chain. */
export interface EventLogCapability {
  /** The event with this id, or null when there is none. */
  getById(id: string): Promise<BaseEventJSON | null>;
}

/**
 * What a plugin route handler receives besides the request: the same
 * capabilities a trigger handler gets. Events it emits start a new causation
 * chain, since nothing in Laika caused the request.
 */
export type RouteCtx = HandlerContextBase;

/**
 * An HTTP route served by a plugin (`registerPlugin(..., { routes })`). The
 * handler speaks the web standard: it gets a `Request` (read the raw body with
 * `request.text()` when you need to verify a signature) and returns a
 * `Response`. A thrown error becomes a 500.
 */
export interface PluginRoute {
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Absolute path, starting with `/api/` or `/public/`. Exact match. */
  readonly path: string;
  readonly handler: (request: Request, ctx: RouteCtx) => Response | Promise<Response>;
}

/** Sees the lower-cased headers of each HTTP request, before it is handled. */
export type RequestObserver = (headers: Readonly<Record<string, string>>) => void;

/**
 * Result of resolving a skill's MCP server tools. Either the tools are ready to
 * hand to `agent.run`, or the user must complete OAuth via `authorizeUrl`.
 */
export type McpConnectResult =
  | { status: "ready"; tools: SkillTool[] }
  | { status: "auth_required"; authorizeUrl: string; serverUrl: string };

export interface McpConnectOptions {
  /**
   * The policy of each of the servers' tools, by its real name. Return
   * nothing to keep the usual one: `free` for a tool the server marks
   * read-only (`readOnly`), else the default policy. `destructive` is the
   * server's own hint that a tool may destroy something. Both are hints a
   * server gives about itself: name the tools that must ask.
   */
  readonly policy?: (
    tool: string,
    hints: { readonly readOnly: boolean; readonly destructive: boolean },
  ) => ToolPolicy | undefined;
}

export interface McpCapability {
  /**
   * Connect to the skill's declared MCP servers (`makeSkill(..., { mcpServers })`)
   * — or the explicit `urls` passed here — and resolve their tools as
   * `SkillTool[]` ready for `agent.run`. If any server still needs OAuth,
   * returns `auth_required` with the URL to send the user to (the
   * `/api/mcp/callback` route finishes the flow).
   */
  connect(urls?: string[], opts?: McpConnectOptions): Promise<McpConnectResult>;
}

export interface AgentCapability {
  run(opts: {
    goal: string;
    tools: SkillTool[];
    system?: string;
    maxSteps?: number;
    timeoutMs?: number;
    /**
     * An alias (`fast` | `default` | `smart`) runs on that alias's model;
     * another string is a model id of the default vendor. Unset: the
     * handler's `model` (the option of `onMessage` / `onSchedule`), else the
     * default model.
     */
    model?: ModelChoice;
    /** Under 25 words unless asked for more. Default true; see BRIEF_REPLY. */
    brief?: boolean;
    /**
     * Show the answer in the chat while it is written. Default: as `brief`
     * (an answer for the chat). Pass false when the handler replies with
     * something other than the answer as it comes.
     */
    stream?: boolean;
    onStep?: (step: AgentStep) => void;
  }): Promise<AgentResult>;
}

export interface AssetsCapability {
  /**
   * Store bytes as a message attachment and get its descriptor back (kind is
   * chosen from the mime type / filename). Hand the result to `reply(..., {
   * attachments })` to send it in a message. The bytes live server-side under
   * `storage/assets`, served by `GET /api/assets/:filename`.
   */
  store(
    bytes: Uint8Array | Buffer,
    opts: { mimeType: string; filename: string },
  ): Promise<Attachment>;
  /** Convenience: store a markdown document and get its attachment descriptor. */
  storeMarkdown(content: string, filename: string): Promise<Attachment>;
  /**
   * The bytes of a stored asset, by its stored filename (the last segment of
   * an attachment's url; a call's `transcriptAssetId` is one). Fetched from a
   * peer when this server does not have it. Null when nobody has it, it was
   * deleted by a retention rule, or the name is unsafe.
   */
  read(name: string): Promise<Buffer | null>;
}

export interface MemoryCapability {
  /**
   * Persist a durable fact in Laika's long-term memory. Near-identical
   * existing memories are refreshed instead of duplicated (`deduped: true`).
   */
  remember(content: string, opts?: { kind?: string }): Promise<RememberResult>;
  /** Semantic top-K recall (MiniLM cosine). Empty when nothing clears minScore. */
  recall(
    query: string,
    opts?: { limit?: number; minScore?: number },
  ): Promise<RecalledMemory[]>;
  /** Most recently touched memories, newest first. */
  list(limit?: number): Promise<MemoryRecord[]>;
  /** Delete a memory by id. Resolves false when the id didn't exist. */
  forget(id: string): Promise<boolean>;
}

/** How a thread ended, for a skill that waited on it. */
export interface ThreadOutcome {
  threadId: string;
  state: "completed" | "failed" | "cancelled" | "interrupted";
  /** The thread's answer, when it completed. */
  answer?: string;
  stopReason?: "completed" | "max_steps" | "timeout" | "tool_error";
  error?: string;
}

/**
 * Agent threads (docs/agent-threads.md): hand a long task to a background
 * agent run. A skill's threads get the same tools the main conversation has
 * (the instruction-skill tools), and their results do NOT go to the chat:
 * the skill gets them, through `wait` or an `onEvent(ThreadCompletedEvent)`
 * handler filtering on its own `parentId` (`skill:<name>`).
 */
export interface ThreadsCapability {
  /** Start a thread; resolves once it is logged, not when it ends. */
  spawn(opts: {
    title: string;
    /**
     * The thread's `#name` (`a-z0-9` and dashes; free text is made into
     * one). Refused when another thread has it. Default: from the title,
     * with `-2`, `-3`… when taken.
     */
    name?: string;
    /** One line on what it is about; default the title. */
    description?: string;
    /** Self-contained: the thread sees nothing else. */
    goal: string;
    context?: string;
    /** A subset of the main thread's tool names; default all. */
    tools?: string[];
    model?: "default" | "fast" | "smart";
    maxSteps?: number;
    timeoutMs?: number;
  }): Promise<{ threadId: string }>;
  /**
   * Resolves when the thread ends. It holds the handler open that long, so
   * keep it for short threads; for long ones reply first and pick the result
   * up in an `onEvent(ThreadCompletedEvent)` handler.
   */
  wait(threadId: string): Promise<ThreadOutcome>;
  /** Stop a running thread. Resolves false when it had already ended. */
  cancel(threadId: string): Promise<boolean>;
}

export interface SecretCapability {
  /**
   * Read-and-delete the real value of a "secret" message (e.g. a pasted OAuth
   * code) by its message id — typically `ctx.message.id`. Returns null if the
   * value was never deposited or has already been consumed. The plaintext lives
   * only transiently in server memory; everywhere it persists it's "******".
   *
   * The value comes back wrapped in {@link Redacted} so it can't leak via a
   * stray log/serialization — call `Redacted.value(secret)` (import `Redacted`
   * from `effect`) to unwrap it at the exact point of use.
   */
  consume(messageId: string): Promise<Redacted.Redacted<string> | null>;
}

export interface IntrospectionCapability {
  /**
   * Tools that let the Agent answer questions about Laika itself — its installed
   * skills, its backend capabilities/services, and how the classifier and event
   * flow work. Hand them to `agent.run` when the user asks "what can you do?",
   * "how does the classifier work?", "what skills do you have?", etc.
   */
  tools(): SkillTool[];
}

/** Result of a Stagehand browser-agent run (subset of Stagehand's `AgentResult`). */
export interface BrowserAgentResult {
  readonly success: boolean;
  readonly message: string;
  readonly actions: ReadonlyArray<Record<string, unknown>>;
  readonly completed: boolean;
}

/**
 * A single, short-lived browser page handed to a skill for the duration of one
 * {@link BrowserCapability.open} call. It exposes Stagehand's AI methods
 * (`act` / `extract` / `observe` / `agent`) alongside the raw page primitives
 * (`goto` / `click` / `eval` / …). The page — and its browser — are closed
 * automatically when the `open` callback settles.
 */
export interface BrowserPage {
  /** Perform a natural-language action on the page (e.g. "click the login button"). */
  act(instruction: string, options?: Record<string, unknown>): Promise<unknown>;
  /** Extract page text, or structured data when given an instruction (+ optional Zod schema). */
  extract(): Promise<unknown>;
  extract(instruction: string, schema?: unknown): Promise<unknown>;
  /** Observe candidate actions/elements on the page, optionally guided by an instruction. */
  observe(instruction?: string): Promise<unknown[]>;
  /**
   * Run an autonomous Stagehand agent against this page until the goal is met.
   * Combines `stagehand.agent({...})` with `agent.execute(instruction)`.
   */
  agent(
    instruction: string,
    options?: { model?: string; systemPrompt?: string; maxSteps?: number },
  ): Promise<BrowserAgentResult>;
  /** Navigate the page to a URL. */
  goto(
    url: string,
    options?: { waitUntil?: string; timeout?: number },
  ): Promise<void>;
  /** Click at viewport coordinates (semantic clicks should use {@link act}). */
  click(x: number, y: number): Promise<void>;
  /** Type text into the focused element. */
  type(text: string): Promise<void>;
  /** Evaluate an expression/function in the page context. Alias of {@link evaluate}. */
  eval<R = unknown>(
    pageFunctionOrExpression: string | ((arg?: unknown) => R),
    arg?: unknown,
  ): Promise<R>;
  evaluate<R = unknown>(
    pageFunctionOrExpression: string | ((arg?: unknown) => R),
    arg?: unknown,
  ): Promise<R>;
  /** Full outer HTML of the current document. */
  content(): Promise<string>;
  title(): Promise<string>;
  url(): string;
  /**
   * A PNG of the viewport; `fullPage` takes the whole document, `clip` one
   * rectangle of it (CSS pixels).
   */
  screenshot(options?: {
    fullPage?: boolean;
    clip?: { x: number; y: number; width: number; height: number };
  }): Promise<Buffer>;
  /**
   * Size the viewport in CSS pixels. `deviceScaleFactor` 2 makes a
   * screenshot twice as many pixels wide, for a sharp image on a phone.
   */
  setViewportSize(
    width: number,
    height: number,
    options?: { deviceScaleFactor?: number },
  ): Promise<void>;
  waitForTimeout(ms: number): Promise<void>;
}

export interface BrowserCapability {
  /**
   * Open a fresh, isolated browser page, run `fn` against it, and close the page
   * (and its browser session) automatically when `fn` settles — whether it
   * resolves or throws. Each call gets its own single page; skills never manage
   * the browser lifecycle themselves. Rejects with the underlying error if the
   * browser can't start or `fn` throws.
   */
  open<T>(fn: (page: BrowserPage) => Promise<T>): Promise<T>;
}

export interface CallCapability {
  /**
   * Invite the user to a call in one of this plugin's own modes (its short
   * id, as in `calls: [{ id }]`): one assistant message with Answer, Later
   * and Not now. Answer starts the call on the client; Later brings the
   * invitation back after `snoozeMinutes`; Not now, or no answer before
   * `expiresMinutes`, ends it. Nothing is sent when a call is on, or when an
   * invitation to this mode is still open or snoozed: the result says why.
   * Rejects for a mode the plugin does not have, or options out of range.
   */
  invite(mode: string, options?: CallInviteOptions): Promise<CallInviteResult>;
}

export interface HandlerContextBase {
  ai: AiCapability;
  bash: BashCapability;
  http: HttpCapability;
  agent: AgentCapability;
  introspection: IntrospectionCapability;
  browser: BrowserCapability;
  mcp: McpCapability;
  eventLog: EventLogCapability;
  secret: SecretCapability;
  memory: MemoryCapability;
  assets: AssetsCapability;
  threads: ThreadsCapability;
  call: CallCapability;
  reply: (
    content: string,
    opts?: {
      type?: ProjectedMessage["type"];
      metadata?: Record<string, unknown>;
      /**
       * Action-button labels to render under this assistant message. The next
       * user message is matched against these labels server-side (no skill
       * runs); pressing a button submits its label. The loose preset
       * (`questionPrompt` in `@laika/shared/message.prompt`): labels, then the
       * model; any other reply closes it. Ignored when `prompt` is given.
       */
      actions?: string[];
      /**
       * What this message asks, with its own rules: buttons, how a reply is
       * matched, whether a second or late answer counts, its timeout. Start
       * from a preset and change what differs, e.g.
       * `{ ...questionPrompt(["Approve", "Reject"]), match: "exact" }`. The
       * answer arrives as `MessageActionSelectedEvent` (`selected` is the
       * label, `buttonId` the id when the client sent it). Takes the place of
       * `actions` and `answerTimeoutMs`.
       */
      prompt?: MessagePrompt;
      /**
       * How long (ms) to wait for an answer to `actions` before the server
       * auto-cancels the question (emits `MessageActionSelectedEvent` with
       * `selected: null`, which your `onEvent(MessageActionSelectedEvent)`
       * handler should treat as "no response"). Defaults to 10 minutes. Only
       * meaningful alongside `actions`.
       */
      answerTimeoutMs?: number;
      /**
       * Files to render below the message — images, markdown documents, audio,
       * or rich URL links. Build image/markdown/audio descriptors with
       * {@link AssetsCapability.store} (they must be stored to get a URL).
       */
      attachments?: Attachment[];
    },
  ) => Promise<void>;
  emit: <D>(event: BaseEvent<D> | { type: string; data: D }) => Promise<void>;
  /**
   * Update the transient "thinking" status shown under the last message while
   * this handler runs. Pass a short, user-facing phrase ("Checking the
   * weather…"); pass `null` to clear it early. It's reset automatically when the
   * handler finishes, so you usually only call this to set custom text.
   */
  thinking: (text: string | null) => Promise<void>;
  storage: KVStore;
  logger: SkillLogger;
  /**
   * This plugin's own registered tools (`registerPlugin(..., { tools })`),
   * shared and `visibility: "plugin"` alike, under their bare names and
   * already bound to this context: ready for `agent.run({ tools })`.
   */
  ownTools: () => PluginTool[];
}

export interface MsgCtx extends HandlerContextBase {
  message: ProjectedMessage;
  history: ProjectedMessage[];
  /**
   * `message.content` rewritten to stand on its own, set only when the
   * conversation supplied something the message was missing — a date behind
   * "tomorrow", the referent of "that one". Undefined means the message was
   * already self-contained.
   *
   * Prefer it over `message.content` when interpreting what the user ASKED
   * FOR; keep using `message.content` when echoing their words back. It saves
   * a handler from hand-rolling its own pass over `history`, which is how the
   * same date ends up resolved differently in five skills.
   */
  resolved?: string;
}

export interface CmdCtx extends HandlerContextBase {
  message: ProjectedMessage;
  args: string;
}

export interface EvtCtx<D = unknown> extends HandlerContextBase {
  event: BaseEvent<D>;
}

export interface SchedCtx extends HandlerContextBase {
  firedAt: Date;
}

export type EventSubscription<D = unknown> = {
  readonly cls: EventClass<D>;
};
