import { Config } from "effect";

/**
 * Where your own plugins and skills live: `$XDG_CONFIG_HOME/laika`, else
 * `~/.config/laika`. One folder holds both: a subfolder with a
 * `<name>.plugin.ts` is a code plugin, one with only a `SKILL.md` an
 * instruction skill.
 */
export const userPluginDir = (xdgConfigHome = ""): string => {
  const xdg = xdgConfigHome.trim();
  return xdg ? `${xdg.replace(/\/+$/, "")}/laika` : "~/.config/laika";
};

/** A comma-separated env list: trimmed, empties dropped. */
export const splitList = (raw: string): string[] =>
  raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

/** An origin list: trailing slashes dropped, so `${origin}/api/…` is clean. */
const originList = (raw: string): string[] =>
  splitList(raw).map((s) => s.replace(/\/+$/, ""));

/** The capability every server on this OS has: `macos`, `linux`, or none. */
export const platformCapability = (
  platform: string = process.platform,
): string | null =>
  platform === "darwin" ? "macos" : platform === "linux" ? "linux" : null;

/** A capability list with the platform added (once). */
export const withPlatform = (
  list: ReadonlyArray<string>,
  platform: string = process.platform,
): string[] => {
  const os = platformCapability(platform);
  return os && !list.includes(os) ? [...list, os] : [...list];
};

export const AppConfig = {
  port: Config.withDefault(Config.Number("PORT"), 3000),
  /** Bind address. Unset keeps Node's default (every interface). */
  host: Config.option(Config.String("HOST")),
  // ── Several servers (see README "Several servers") ───────────────────────
  /** This server's name: the `origin` of every event it writes. */
  node: Config.withDefault(Config.String("LAIKA_NODE"), "local"),
  /** Origins of the other servers whose events this one replicates. */
  peers: Config.map(Config.withDefault(Config.String("LAIKA_PEERS"), ""), originList),
  /** Ordered origins handed to clients by GET /api/servers. */
  servers: Config.map(
    Config.withDefault(Config.String("LAIKA_SERVERS"), ""),
    originList,
  ),
  /**
   * What this server can do: `LAIKA_CAPABILITIES` plus its platform (`macos`
   * or `linux`), added automatically. Reported by /api/health; a plugin's
   * `requires` is checked against it (README "capabilities").
   */
  capabilities: Config.map(
    Config.withDefault(Config.String("LAIKA_CAPABILITIES"), ""),
    (raw) => withPlatform(splitList(raw)),
  ),
  /**
   * Shared secret between the servers. Sent as `Authorization: Bearer` on
   * replication requests; when set, a peer stream without it gets 401. Only
   * a peer that presented it receives sensitive events
   * (`events/events.sensitive.ts`).
   */
  peerToken: Config.option(Config.Redacted("LAIKA_PEER_TOKEN")),
  /**
   * Whether skill cron jobs and custom schedules fire on this server. Turn it
   * off on all but one server, or every server fires every schedule.
   */
  runsSchedules: Config.withDefault(Config.Boolean("LAIKA_RUNS_SCHEDULES"), true),
  /**
   * The policy of a plugin tool that names none and is not `readOnly`
   * (actions/actions.gate.ts): `free` runs it, `ask` waits for the user's
   * Approve. Anything else is `free`.
   */
  toolPolicyDefault: Config.map(
    Config.withDefault(Config.String("LAIKA_TOOL_POLICY_DEFAULT"), "free"),
    (raw): "free" | "ask" => (raw.trim().toLowerCase() === "ask" ? "ask" : "free"),
  ),
  nodeEnv: Config.withDefault(Config.String("NODE_ENV"), "development"),
  eventsDbPath: Config.withDefault(
    Config.String("EVENTS_DB_PATH"),
    "storage/events.sqlite",
  ),
  messagesDbPath: Config.withDefault(
    Config.String("DB_PATH"),
    "storage/messages.dev.db",
  ),
  skillsDbPath: Config.withDefault(
    Config.String("SKILLS_DB_PATH"),
    "storage/skills.sqlite",
  ),
  memoryDbPath: Config.withDefault(
    Config.String("MEMORY_DB_PATH"),
    "storage/memory.sqlite",
  ),
  classifierThreshold: Config.withDefault(
    Config.Number("CLASSIFIER_THRESHOLD"),
    0.55,
  ),
  // ── The Jev tier (see core/router.service.ts) ────────────────────────────
  // Above this MiniLM score the local classifier is trusted outright and no
  // remote call is made. Below it — and above `classifierThreshold`, where
  // MiniLM used to decide alone — the router escalates to TypeSafe. 0.85 is
  // where the measured misroutes start: every mis-routed case in
  // tools/route-check scored under it, and every correct one that MiniLM got
  // on its own scored at or above it.
  routerFastPath: Config.withDefault(Config.Number("ROUTER_FAST_PATH"), 0.85),
  // Jev returns calibrated confidence; below this its answer is treated as "I
  // don't know" and MiniLM's own threshold decides instead. Above it, Jev wins
  // — including when it answers "none" over a weak MiniLM match, which is the
  // case that stops "write me a haiku about rain" reaching the weather skill.
  // So this is the line between "the remote tier decides" and "the local one
  // does", not a safety net that makes escalation free.
  routerMinConfidence: Config.withDefault(
    Config.Number("ROUTER_MIN_CONFIDENCE"),
    0.5,
  ),
  // Off switch for the remote tier. With it false (or no TYPESAFE_API_KEY, or
  // AI_PROVIDER=fake) the router is exactly the MiniLM-only classifier it was.
  typesafeEnabled: Config.withDefault(Config.Boolean("TYPESAFE_ENABLED"), true),
  typesafeApiKey: Config.option(Config.Redacted("TYPESAFE_API_KEY")),
  // Pinned rather than the `jev-latest` alias: the alias moves when a new
  // model ships, and the confidence thresholds above are tuned per version.
  typesafeModel: Config.withDefault(Config.String("TYPESAFE_MODEL"), "jev-1.13.0"),
  // Per attempt. Routing is on the message path, so give up early and fall
  // back to MiniLM rather than making the user wait on a slow network.
  typesafeTimeoutMs: Config.withDefault(
    Config.Number("TYPESAFE_TIMEOUT_MS"),
    5_000,
  ),
  // How many leading words the classifier embeds as a "head" window, scored
  // alongside the full message so a leading imperative ("create a note …")
  // isn't diluted by trailing content. See classifier.service.ts.
  classifierHeadWords: Config.withDefault(
    Config.Number("CLASSIFIER_HEAD_WORDS"),
    6,
  ),
  // Idle watchdog for the "thinking" status: if it stays lit this long with no
  // further update (a hung skill handler that never settles — JS can't cancel a
  // stuck Promise), force-clear it and post a timeout message so the UI unsticks.
  /** IANA zone that schedules made on the Cron page run in. */
  userTimezone: Config.withDefault(
    Config.String("USER_TIMEZONE"),
    "UTC",
  ),
  thinkingTimeoutMs: Config.withDefault(
    Config.Number("THINKING_TIMEOUT_MS"),
    120_000,
  ),
  // openai | gemini | anthropic | fake. `fake` answers offline from the prompt
  // and calls no vendor — it is how the root tests/ e2e suite drives the real
  // pipeline without paying per token (see core/language-model.fake.ts).
  aiProvider: Config.withDefault(Config.String("AI_PROVIDER"), "gemini"),
  /** Pins AI_PROVIDER=fake to an exact reply instead of echoing the prompt. */
  fakeAiResponse: Config.option(Config.String("FAKE_AI_RESPONSE")),
  openaiApiKey: Config.option(Config.Redacted("OPENAI_API_KEY")),
  geminiApiKey: Config.option(Config.Redacted("GOOGLE_GENERATIVE_AI_API_KEY")),
  anthropicApiKey: Config.option(Config.Redacted("ANTHROPIC_API_KEY")),
  // key (ANTHROPIC_API_KEY) | ant: the OAuth token of the `ant` CLI's
  // signed-in profile (`ant auth login`), refreshed by `ant` as it expires |
  // command: ANTHROPIC_TOKEN_COMMAND, a shell command that prints a token
  // (bare, or JSON with access_token and expires_at).
  anthropicCredentials: Config.withDefault(
    Config.String("ANTHROPIC_CREDENTIALS"),
    "key",
  ),
  anthropicTokenCommand: Config.option(Config.String("ANTHROPIC_TOKEN_COMMAND")),
  openaiModel: Config.withDefault(Config.String("OPENAI_MODEL"), "gpt-4o-mini"),
  geminiModel: Config.withDefault(
    Config.String("GEMINI_MODEL"),
    // Flash-Lite: ~1 s a call. Plain Flash thinks before every answer
    // (2.5–6 s), and an agent pays that on each of its rounds.
    "gemini-flash-lite-latest",
  ),
  // How much GEMINI_MODEL thinks before it answers: `low`, `medium` or
  // `high`. Unset: the model's default, which on a thinking model is the
  // slow part of every agent round.
  geminiThinkingLevel: Config.option(Config.String("GEMINI_THINKING_LEVEL")),
  anthropicModel: Config.withDefault(
    Config.String("ANTHROPIC_MODEL"),
    "claude-haiku-4-5-20251001",
  ),
  // ── LanguageModel aliases (see core/language-model.service.ts) ───────────
  // "vendor:model", e.g. "anthropic:claude-sonnet-5-5". Unset → the default
  // model (AI_PROVIDER + its *_MODEL). An agent thread picks one by alias.
  languageModelFast: Config.option(Config.String("LANGUAGE_MODEL_FAST")),
  languageModelSmart: Config.option(Config.String("LANGUAGE_MODEL_SMART")),
  // ── Live voice calls (see core/realtime-voice.service.ts) ────────────────
  // Gemini Live, with GOOGLE_GENERATIVE_AI_API_KEY; AI_PROVIDER=fake is offline.
  callVoiceModel: Config.withDefault(Config.String("CALL_VOICE_MODEL"), "gemini-3.8-live"),
  /**
   * Days a finished call's transcript is kept (see calls/calls.retention.ts).
   * Raw text: unset, empty, 0 or garbage keeps it forever.
   */
  callTranscriptDays: Config.withDefault(Config.String("CALL_TRANSCRIPT_DAYS"), ""),
  /** One of Gemini's prebuilt voices. Unset: the model's own default. */
  callVoiceName: Config.option(Config.String("CALL_VOICE_NAME")),
  // ── DecisionModel (see core/decision-model.service.ts) ───────────────────
  // jev (TypeSafe, needs TYPESAFE_API_KEY) | gemini (Gemini Decision, needs
  // GOOGLE_GENERATIVE_AI_API_KEY) | off. Off, or no key, keeps routing local.
  decisionModel: Config.withDefault(Config.String("DECISION_MODEL"), "jev"),
  geminiDecisionModel: Config.withDefault(
    Config.String("GEMINI_DECISION_MODEL"),
    "gemini-decision-1",
  ),
  // ── Agent threads (see threads/threads.service.ts) ──────────────────────
  // How many may run at once; a spawn past that is refused, a message waits.
  // A thread waiting (for the user, a job, a later time) takes no slot.
  threadsMax: Config.withDefault(Config.Number("THREADS_MAX"), 5),
  threadMaxSteps: Config.withDefault(Config.Number("THREAD_MAX_STEPS"), 40),
  // One run's wall-clock cap.
  threadTimeoutMs: Config.withDefault(
    Config.Number("THREAD_TIMEOUT_MS"),
    15 * 60_000,
  ),
  // Work time per thread over all its runs, waiting not counted. At the
  // limit the thread asks the user whether to go on (Continue / Stop).
  threadWorkLimitMs: Config.withDefault(
    Config.Number("THREAD_WORK_LIMIT_MS"),
    4 * 3_600_000,
  ),
  // Tokens (in + out, every model call) per thread over all its runs. At
  // the limit the thread asks, as at the work limit. 0 turns it off.
  threadTokenLimit: Config.withDefault(
    Config.Number("THREAD_TOKEN_LIMIT"),
    2_000_000,
  ),
  // A background job (start_job) is killed after this long.
  threadJobTimeoutMs: Config.withDefault(
    Config.Number("THREAD_JOB_TIMEOUT_MS"),
    2 * 3_600_000,
  ),
  // At most one progress event per job this often.
  threadJobProgressMs: Config.withDefault(
    Config.Number("THREAD_JOB_PROGRESS_MS"),
    10_000,
  ),
  // Where a job's output file and the files it writes go, one folder per
  // job. Relative to the core cwd, beside the sqlite logs.
  threadJobsDir: Config.withDefault(
    Config.String("THREAD_JOBS_DIR"),
    "storage/thread-jobs",
  ),
  // Per Gemini Decision request; then fall back to MiniLM, as with Jev.
  geminiDecisionTimeoutMs: Config.withDefault(
    Config.Number("GEMINI_DECISION_TIMEOUT_MS"),
    5_000,
  ),
  vapidPublicKey: Config.option(Config.String("VAPID_PUBLIC_KEY")),
  vapidPrivateKey: Config.option(Config.Redacted("VAPID_PRIVATE_KEY")),
  vapidSubject: Config.withDefault(
    Config.String("VAPID_SUBJECT"),
    "mailto:noreply@laika.app",
  ),
  // APNs (native LaikaIOS shell) — token-based auth. Team ID (developer
  // account), the .p8 signing key's Key ID, and the key itself: either inline
  // PEM (APNS_KEY_P8, "\n" escapes accepted) or a path to the AuthKey file
  // (APNS_KEY_P8_PATH). Team, key id, key and topic must all be set to
  // enable sends.
  apnsTeamId: Config.option(Config.String("APNS_TEAM_ID")),
  apnsKeyId: Config.option(Config.String("APNS_KEY_ID")),
  apnsKeyP8: Config.option(Config.Redacted("APNS_KEY_P8")),
  apnsKeyP8Path: Config.option(Config.String("APNS_KEY_P8_PATH")),
  // The iOS app's bundle id (`apns-topic` header): LAIKA_BUNDLE_ID in its
  // Laika.local.xcconfig. Required, with the key, to enable sends.
  apnsTopic: Config.option(Config.String("APNS_TOPIC")),
  // "sandbox" for Xcode/dev builds, "production" for TestFlight/App Store.
  apnsEnv: Config.withDefault(Config.String("APNS_ENV"), "sandbox"),
  // Public-facing origin, used to build OAuth redirect URIs (e.g. the MCP
  // callback) and plugins' own callback URLs. Prod: https://laika.example.com
  publicUrl: Config.withDefault(
    Config.String("PUBLIC_URL"),
    "http://localhost:3000",
  ),
  // Browser automation (Stagehand). Connection precedence (see browser.service):
  //   1. CHROME_URL → attach to an existing Chrome over CDP (local / tunneled),
  //      but only when it responds to a `/json/version` probe.
  //   2. otherwise → launch a local Chromium, preferring an explicit executable
  //      path (the devcontainer points these at /usr/bin/chromium for arm64).
  chromeUrl: Config.option(Config.String("CHROME_URL")),
  browserExecutablePath: Config.option(
    Config.String("PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH").pipe(
      Config.orElse(() => Config.String("PUPPETEER_EXECUTABLE_PATH")),
    ),
  ),
  browserHeadless: Config.withDefault(Config.Boolean("BROWSER_HEADLESS"), true),
  // Untracked storage for per-MCP-server OAuth state (dynamic client
  // registration, tokens, PKCE verifier), one subdirectory per server URL.
  // Lives at the repo root (../../storage from the core cwd) — dev layout;
  // dist/start.sh sets MCP_STORAGE_DIR for prod.
  mcpStorageDir: Config.withDefault(
    Config.String("MCP_STORAGE_DIR"),
    "../../storage/mcp",
  ),
  // Untracked storage for message attachments (uploaded images + markdown
  // documents). Relative to the core cwd → `packages/core/storage/assets`,
  // alongside the sqlite logs; served by GET /api/assets/:filename. In prod set
  // an absolute path on the persistent volume.
  assetsDir: Config.withDefault(Config.String("ASSETS_DIR"), "storage/assets"),
  // Repo-root plugins/ (../../ from the core cwd). The deploy bundle sets
  // SKILLS_DIR, since its layout is flat.
  skillsDir: Config.withDefault(Config.String("SKILLS_DIR"), "../../plugins"),
  // Your own plugins and skills, the ones that don't belong in this repo,
  // loaded after skillsDir from `userPluginDir()`: `~/.config/laika`, or
  // `$XDG_CONFIG_HOME/laika` (which is also how a test or a second install
  // points it elsewhere). A missing folder is skipped. The `laika/*` aliases
  // resolve from any file, and the start scripts (`npm start`,
  // `dist/start.sh`) set NODE_PATH to Laika's node_modules so a plugin's bare
  // imports (`effect`, …) find the same copy core uses.
  userPluginDir: Config.map(
    Config.withDefault(Config.String("XDG_CONFIG_HOME"), ""),
    userPluginDir,
  ),
  // Restart when something changes in a plugin or skill folder there (see
  // plugins/plugins.watcher.ts). `npm start` turns it off: `tsx watch`
  // restarts there instead.
  pluginReload: Config.withDefault(Config.Boolean("PLUGIN_RELOAD"), true),
  // More skill directories, colon-separated, searched after skillsDir: folders
  // of agentskills.io SKILL.md instructions and scripts (no code is imported
  // from them). `~` expands. Empty by default.
  userSkillDirs: Config.withDefault(Config.String("USER_SKILL_DIRS"), ""),
  // Instruction skills whose scripts run on another machine (comma-separated
  // names), and the SSH destination they run on — a host alias whose key is
  // pinned there to a forced command. For skills that drive one machine's own
  // apps while Laika runs elsewhere. Both empty by default: scripts run here.
  skillRemoteSkills: Config.withDefault(Config.String("SKILL_REMOTE_SKILLS"), ""),
  skillRemoteHost: Config.withDefault(Config.String("SKILL_REMOTE_HOST"), ""),
  // ── The unified origin ─────────────────────────────────────────────────────
  // One host serves the whole stack, with the SAME paths in dev and prod:
  //   /        @laika/client-web    (React)         ← the browser client
  //   /api     this server
  //   /robot   @laika/robot                  ← URDF + docs + 3D physics sandbox
  //
  // Dev only: @laika/client-web's source root, which Vite serves in middleware mode
  // (embedded in this process) at the ORIGIN ROOT. Relative to the core cwd →
  // sibling `packages/client-web/`.
  webRoot: Config.withDefault(Config.String("WEB_ROOT"), "../client-web"),
  // Prod only: the built web client the static handler serves at the root. In
  // the deploy bundle, start.sh sets WEB_DIST_DIR=<dir>/web.
  webDistDir: Config.withDefault(Config.String("WEB_DIST_DIR"), "../client-web/dist"),
  // @laika/robot — the robot body's URDF, docs and 3D physics sandbox, served
  // verbatim at /robot. There is no build step: the sandbox loads the URDF at
  // runtime, so the same directory is served in dev and prod and dev edits are
  // live on reload. Relative to the core cwd → sibling `packages/robot/`; the
  // deploy bundle's start.sh sets ROBOT_DIR=<dir>/robot.
  robotDir: Config.withDefault(Config.String("ROBOT_DIR"), "../robot"),
};
