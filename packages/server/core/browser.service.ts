import { Context, Effect, Layer, Option, Redacted } from "effect";
import { Stagehand } from "@browserbasehq/stagehand";
import { AppConfig } from "../runtime/runtime.config";
import { BrowserError } from "../runtime/runtime.errors";
import type { BrowserPage } from "../plugins/plugins.context";

/**
 * Browser automation for skills, backed by [Stagehand](https://docs.stagehand.dev)
 * (CDP-driven Chromium + AI act/extract/observe/agent).
 *
 * The skill-facing surface is deliberately tiny: a single `open(fn)` entrypoint
 * (see {@link BrowserPage} / `BrowserCapability` in `skills/context.ts`). Each
 * call spins up an isolated Stagehand session with exactly **one** page, runs the
 * skill's callback against it, and closes the session automatically when the
 * callback settles — so skills never own a browser handle and can't leak one.
 *
 * The LLM powering act/extract/observe/agent is derived from the same
 * `AI_PROVIDER` + model + API-key config the {@link Ai} service uses (Stagehand
 * talks to providers through the AI SDK, hence the `<provider>/<model>` form and
 * the `GOOGLE_GENERATIVE_AI_API_KEY` env var for Gemini).
 */
const makeBrowser = Effect.gen(function* () {
    const providerRaw = (yield* AppConfig.aiProvider).trim().toLowerCase();
    const openaiKeyOpt = yield* AppConfig.openaiApiKey;
    const geminiKeyOpt = yield* AppConfig.geminiApiKey;
    const anthropicKeyOpt = yield* AppConfig.anthropicApiKey;
    const openaiModel = yield* AppConfig.openaiModel;
    const geminiModel = yield* AppConfig.geminiModel;
    const anthropicModel = yield* AppConfig.anthropicModel;
    const chromeUrlOpt = yield* AppConfig.chromeUrl;
    const execPathOpt = yield* AppConfig.browserExecutablePath;
    const headless = yield* AppConfig.browserHeadless;

    const keyOf = (opt: Option.Option<Redacted.Redacted<string>>) =>
      Option.isSome(opt) ? Redacted.value(opt.value) : undefined;

    // Map the AI service's provider/model/key onto a Stagehand model config.
    // AI-SDK model ids are "<provider>/<model>"; the API key is forwarded so the
    // browser works even when the provider env var isn't present.
    const { modelName, apiKey } =
      providerRaw === "openai"
        ? { modelName: `openai/${openaiModel}`, apiKey: keyOf(openaiKeyOpt) }
        : providerRaw === "anthropic"
          ? {
              modelName: `anthropic/${anthropicModel}`,
              apiKey: keyOf(anthropicKeyOpt),
            }
          : { modelName: `google/${geminiModel}`, apiKey: keyOf(geminiKeyOpt) };

    const model = apiKey ? { modelName, apiKey } : modelName;

    // Resolve the CDP endpoint to attach to. Precedence (re-evaluated per
    // session so a flaky tunnel can come and go):
    //   1. CHROME_URL → an existing Chrome over CDP (local / tunneled), but only
    //      when it actually responds; we probe `/json/version` first.
    //   2. otherwise → launch a local headless Chromium.
    const chromeUrl = Option.isSome(chromeUrlOpt)
      ? chromeUrlOpt.value
      : undefined;
    const localLaunchOptions = {
      headless,
      chromiumSandbox: false,
      ...(Option.isSome(execPathOpt)
        ? { executablePath: execPathOpt.value }
        : {}),
    };

    // Resolve the concrete browser-websocket endpoint for CHROME_URL by querying
    // `/json/version`. Stagehand's CDP client opens the ws URL *directly* (it does
    // not discover it from an http endpoint), and the real `webSocketDebuggerUrl`
    // carries a per-session UUID path (`ws://host:9222/devtools/browser/<id>`) —
    // so a bare `ws://host:9222` or `http://host:9222` both 404. We accept either
    // scheme in CHROME_URL, hit the http(s) version endpoint, and hand back the
    // advertised ws URL. Returns undefined when unreachable → caller falls back.
    const resolveChromeWsEndpoint = (rawUrl: string) =>
      Effect.tryPromise(async () => {
        const u = new URL(rawUrl);
        u.protocol =
          u.protocol === "wss:"
            ? "https:"
            : u.protocol === "ws:"
              ? "http:"
              : u.protocol;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1500);
        try {
          const res = await fetch(`${u.origin}/json/version`, {
            signal: controller.signal,
          });
          if (!res.ok) return undefined;
          const body = (await res.json()) as {
            webSocketDebuggerUrl?: string;
          };
          return body.webSocketDebuggerUrl;
        } finally {
          clearTimeout(timer);
        }
      }).pipe(Effect.orElseSucceed(() => undefined));

    // Pick the launch options for one session, probing CHROME_URL each time.
    const resolveLaunchOptions = Effect.gen(function* () {
      if (chromeUrl) {
        const wsEndpoint = yield* resolveChromeWsEndpoint(chromeUrl);
        if (wsEndpoint) {
          yield* Effect.logDebug(
            `Browser: attaching to CHROME_URL via ${wsEndpoint}`,
          );
          return { cdpUrl: wsEndpoint };
        }
        yield* Effect.logWarning(
          `Browser: CHROME_URL ${chromeUrl} unreachable; falling back to local Chromium`,
        );
      }
      return localLaunchOptions;
    });

    const newStagehand = (
      launchOptions: { cdpUrl: string } | typeof localLaunchOptions,
    ) =>
      new Stagehand({
        env: "LOCAL",
        model,
        verbose: 0,
        disablePino: true,
        localBrowserLaunchOptions: launchOptions,
      });

    /** Wrap the active Stagehand page in the trimmed {@link BrowserPage} surface. */
    const makePage = (sh: Stagehand): BrowserPage => {
      const page = sh.context.activePage();
      if (!page) {
        throw new Error("Stagehand session has no active page after init");
      }
      const evaluate = <R = unknown>(
        expr: string | ((arg?: unknown) => R),
        arg?: unknown,
      ): Promise<R> => page.evaluate(expr as never, arg as never) as Promise<R>;
      return {
        // Stagehand AI methods — operate on this single page.
        act: (instruction, options) =>
          sh.act(instruction as never, options as never),
        extract: (instruction?: unknown, schema?: unknown) =>
          instruction === undefined
            ? sh.extract()
            : schema === undefined
              ? sh.extract(instruction as never)
              : sh.extract(instruction as never, schema as never),
        observe: (instruction?: string) =>
          instruction === undefined
            ? sh.observe()
            : sh.observe(instruction as never),
        agent: (instruction, options) => {
          const config = {
            ...(options?.model ? { model: options.model } : {}),
            ...(options?.systemPrompt
              ? { systemPrompt: options.systemPrompt }
              : {}),
          };
          const a = sh.agent(config as never);
          return a.execute(
            options?.maxSteps != null
              ? { instruction, maxSteps: options.maxSteps }
              : instruction,
          ) as never;
        },
        // Raw page navigation / interaction.
        goto: (url, options) =>
          page.goto(url, options as never).then(() => undefined),
        click: (x, y) => page.click(x, y).then(() => undefined),
        type: (text) => page.type(text),
        eval: evaluate,
        evaluate,
        content: () =>
          page.evaluate(
            "document.documentElement.outerHTML",
          ) as Promise<string>,
        title: () => page.title(),
        url: () => page.url(),
        screenshot: (options) => page.screenshot(options),
        setViewportSize: (width, height, options) =>
          page.setViewportSize(width, height, options),
        waitForTimeout: (ms) => page.waitForTimeout(ms),
      };
    };

    const open = <T>(fn: (page: BrowserPage) => Promise<T>) =>
      Effect.acquireUseRelease(
        Effect.gen(function* () {
          const launchOptions = yield* resolveLaunchOptions;
          return yield* Effect.tryPromise({
            try: async () => {
              const sh = newStagehand(launchOptions);
              await sh.init();
              // Always work in a *fresh* tab rather than hijacking whatever page
              // happens to be focused — important when attaching to an existing
              // Chrome over CDP (CHROME_URL), where the active tab may be the
              // user's own. newPage() becomes the active page, so makePage()'s
              // activePage() (and Stagehand's act/extract) target this new tab.
              await sh.context.newPage();
              return sh;
            },
            catch: (cause) =>
              new BrowserError({
                message: "Failed to start browser session",
                cause,
              }),
          });
        }),
        (sh) =>
          Effect.tryPromise({
            try: () => fn(makePage(sh)),
            catch: (cause) =>
              new BrowserError({
                message: cause instanceof Error ? cause.message : String(cause),
                cause,
              }),
          }),
        (sh) =>
          Effect.promise(() =>
            Promise.resolve(sh.close()).catch(() => undefined),
          ),
      );

    const description =
      "Headless browser automation (Stagehand over CDP). Opens an isolated, " +
      "auto-closed page so skills can navigate, click, extract data, or run an " +
      "autonomous browsing agent.";

    return { open, description };
  });

export class Browser extends Context.Service<
  Browser,
  Effect.Success<typeof makeBrowser>
>()("Browser") {
  static readonly Default = Layer.effect(Browser)(makeBrowser);
}