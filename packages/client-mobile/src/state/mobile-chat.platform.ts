// Platform bootstrap: resolves the KV store, seeds the synchronous caches the
// client-core connection needs (cursor, clientId), and exposes the deps used
// to build the Layer the XState app actor runs on.

import type {
  ServerEventsDeps,
  OpenEventStream,
} from '@laika/client/client-core/server-events';
import {
  clientLayer,
  type ClientServices,
} from '@laika/client/client-core/services/client.layer';
import {
  callLayer,
  type CallServices,
} from '@laika/client/client-core/services/call.layer';
import type { CallAudio } from '@laika/client/client-core/services/call-audio.service';
import {
  makeServerDirectory,
  MAX_SERVERS,
  type ServerDirectory,
} from '@laika/client/client-core/services/server-directory.service';
import {
  startIosNativeRuntime,
  type IosNativeRuntimeHandle,
} from '@laika/client/view/chat.ios-runtime';
import { detectKvStore, type KvStore } from '../platform/ios.kv.js';
import { KvDatabaseAdapter } from '../platform/ios.storage.js';
import { openEventStream } from '../platform/ios.sse.js';
import { makeNativeCallAudio } from '../platform/ios.call-audio.js';
import { makeNativeVoiceRecorder } from '../platform/ios.voice-recorder.js';
import type { VoiceRecorder } from '@laika/client/client-core/services/voice-recorder.service';
import type { ServerContext } from '../platform/ios.notification-actions.js';
import { uuidv7 } from '@laika/shared/uuid-v7';
import { Layer } from 'effect';

const CURSOR_KEY = 'laika.lastSeenEventId';
const CLIENT_ID_KEY = 'laika_client_id';
/** `{ node → seq }`: the per-server cursor, as JSON. */
const SEQ_CURSOR_KEY = 'laika.serverSeqs';
/**
 * The API base the app uses now, with two or more servers. The Swift side
 * reads it (`LaikaConfig.apiBase`) for its own calls: background refresh,
 * server-relative links.
 */
export const CURRENT_API_BASE_KEY = 'laika.currentApiBase';
/**
 * The servers the directory knows now, the build-time list and what
 * `GET /api/servers` added, as JSON: Swift accepts the current choice only
 * when it is one of them (`LaikaConfig.apiBase`).
 */
export const KNOWN_API_BASES_KEY = 'laika.knownApiBases';
/**
 * `{ node → API base }`, as JSON: which server each node answered as, so an
 * invitation's notification (which names its node) is answered on the server
 * it came from, by JS here or by Swift when the app is not running.
 */
export const SERVER_NODES_KEY = 'laika.serverNodes';

/**
 * The ordered server list the native shell hands over beside
 * `__LAIKA_API_BASE__` (`LaikaConfig.apiBases`, from `LAIKA_API_HOSTS`): a
 * JS array, or a comma-separated string. Empty when there is none.
 */
export function getApiBaseUrls(): string[] {
  const raw = (globalThis as { __LAIKA_API_BASES__?: unknown }).__LAIKA_API_BASES__;
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  return list
    .filter((s): s is string => typeof s === 'string')
    .map((s) => s.trim())
    .filter((s) => /^https?:\/\//.test(s))
    .slice(0, MAX_SERVERS);
}

export function getApiBaseUrl(): string {
  const candidate =
    (globalThis as { __LAIKA_API_BASE__?: string }).__LAIKA_API_BASE__ ||
    (typeof process !== 'undefined' ? process.env?.LAIKA_API_BASE : undefined);

  if (candidate && candidate.trim().length > 0) return candidate;

  const origin = (globalThis as { origin?: string }).origin;
  if (typeof origin === 'string' && /^https?:\/\//.test(origin)) {
    return `${origin}/api`;
  }

  // The dev stack `npm start` serves; the native shell normally sets
  // __LAIKA_API_BASE__ from its Info.plist before this runs.
  return 'https://laika.dev.local/api';
}

export const API_BASE_URL: string = getApiBaseUrl();

export interface MobilePlatform {
  kv: KvStore;
  database: KvDatabaseAdapter;
  serverEventsDeps: ServerEventsDeps;
  /** Which server is in use, from the build-time list and discovery. */
  directory?: ServerDirectory['Service'];
  /** Extra Effect services for the app actor (tests: a TestClock). */
  services?: Layer.Layer<never>;
  /** The voice call's audio and socket (the native module's, or a test's). */
  callAudio: CallAudio['Service'];
  /** The composer's recorder; none where the native module is missing. */
  voiceRecorder?: VoiceRecorder['Service'];
  /** The servers as an invitation's notification needs them. */
  serverContext: () => ServerContext;
}

export interface PlatformOptions {
  kv?: KvStore;
  apiBaseUrl?: string;
  /** The ordered server list (default: what the native shell set). */
  apiBaseUrls?: ReadonlyArray<string>;
  /** The directory's fetch (tests: a fake network). */
  fetch?: Parameters<typeof makeServerDirectory>[0]['fetch'];
  openStream?: OpenEventStream;
  /** Extra Effect services for the app actor — a test's TestClock. */
  services?: Layer.Layer<never>;
  /**
   * The voice call's audio: a test passes a scripted one. Default: the
   * native `CallModule` where the runtime has it, unavailable elsewhere.
   */
  callAudio?: CallAudio['Service'];
  /**
   * The composer's recorder: a test passes a fake. Default: the native
   * `Recorder` module where the runtime has it, none elsewhere.
   */
  voiceRecorder?: VoiceRecorder['Service'];
}

// Test seam: the app boots through initPlatform() with no props, so tests
// inject fakes (in-memory KV, scripted SSE stream) here before render.
let platformOptionsOverride: PlatformOptions | null = null;
export function setPlatformOptionsForTesting(
  options: PlatformOptions | null,
): void {
  platformOptionsOverride = options;
}

export async function initPlatform(
  options?: PlatformOptions,
): Promise<MobilePlatform> {
  const merged = { ...platformOptionsOverride, ...options };
  const kv = merged.kv ?? detectKvStore();
  const database = new KvDatabaseAdapter(kv);

  // client-core reads the cursor synchronously — seed a write-through cache.
  let cursorCache = await kv.getItem(CURSOR_KEY);

  let clientId = await kv.getItem(CLIENT_ID_KEY);
  if (!clientId) {
    clientId = `ios_${uuidv7()}`;
    await kv.setItem(CLIENT_ID_KEY, clientId);
  }

  // The per-server seq cursor, also read synchronously.
  const seqCache = parseSeqs(await kv.getItem(SEQ_CURSOR_KEY));

  // The directory picks the server. It starts from the build-time list
  // (or the one server the shell set) and, like the web client, asks the
  // servers for the others (`GET /api/servers`), keeping the build-time
  // list after them as the fallback. With one server and no answer, nothing
  // probes: today's behaviour.
  const nodeBases: Record<string, string> = parseNodeBases(
    await kv.getItem(SERVER_NODES_KEY),
  );
  const given = merged.apiBaseUrls ?? getApiBaseUrls();
  const start =
    (globalThis as { __LAIKA_API_BASE__?: string }).__LAIKA_API_BASE__ ||
    merged.apiBaseUrl ||
    getApiBaseUrl();
  const bases = given.length > 1 ? given : [start];
  const directory = makeServerDirectory({
    servers: bases,
    discover: true,
    keepGiven: true,
    ...(merged.fetch ? { fetch: merged.fetch } : {}),
    onChange: (choice) => {
      void kv.setItem(CURRENT_API_BASE_KEY, choice.baseUrl);
      if (choice.node && nodeBases[choice.node] !== choice.baseUrl) {
        nodeBases[choice.node] = choice.baseUrl;
        void kv.setItem(SERVER_NODES_KEY, JSON.stringify(nodeBases));
      }
    },
    onServers: (servers) => {
      void kv.setItem(KNOWN_API_BASES_KEY, JSON.stringify(servers));
    },
  });
  await kv.setItem(CURRENT_API_BASE_KEY, directory.snapshot().baseUrl);
  await kv.setItem(KNOWN_API_BASES_KEY, JSON.stringify(directory.servers()));

  const serverEventsDeps: ServerEventsDeps = {
    get apiBaseUrl() {
      return directory.snapshot().baseUrl;
    },
    getClientId: () => clientId,
    cursor: {
      get: () => cursorCache,
      set: (id) => {
        cursorCache = id;
        void kv.setItem(CURSOR_KEY, id);
      },
    },
    currentNode: () => directory.snapshot().node,
    seqCursor: {
      get: (node) => seqCache[node] ?? null,
      set: (node, seq) => {
        seqCache[node] = seq;
        void kv.setItem(SEQ_CURSOR_KEY, JSON.stringify(seqCache));
      },
    },
    openStream: merged.openStream ?? adaptOpenStream,
  };

  return {
    kv,
    database,
    serverEventsDeps,
    serverContext: () => ({
      current: directory.snapshot().baseUrl,
      servers: directory.servers(),
      nodeBases: { ...nodeBases },
    }),
    directory,
    services: merged.services,
    callAudio: merged.callAudio ?? makeNativeCallAudio(),
    voiceRecorder: merged.voiceRecorder ?? makeNativeVoiceRecorder(),
  };
}

const parseNodeBases = (raw: string | null): Record<string, string> => {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (e): e is [string, string] => typeof e[1] === 'string',
      ),
    );
  } catch {
    return {};
  }
};

const parseSeqs = (raw: string | null): Record<string, number> => {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (e): e is [string, number] => typeof e[1] === 'number',
      ),
    );
  } catch {
    return {};
  }
};

const adaptOpenStream: OpenEventStream = (url, handlers) =>
  openEventStream(url, {
    onOpen: () => handlers.onOpen(),
    onEvent: (data) => handlers.onEvent('event', data),
    onError: (error) => handlers.onError(error),
  });

/** The Effect services the app actor runs on, for this platform. */
export const createMobileAppLayer = (
  platform: MobilePlatform,
): Layer.Layer<ClientServices> => {
  const layer = clientLayer({
    database: platform.database,
    serverEvents: platform.serverEventsDeps,
    ...(platform.directory ? { directory: platform.directory } : {}),
    ...(platform.voiceRecorder ? { recorder: platform.voiceRecorder } : {}),
  });
  return platform.services ? Layer.merge(layer, platform.services) : layer;
};

/**
 * The call services on this platform: the native `CallModule` through the
 * shared call session (`ios.call-audio.ts`), on the server the app uses when
 * a call starts. Where the module is missing, calls are unavailable: no Call
 * button, and Answer on an invitation says why.
 */
export const createMobileCallLayer = (
  platform: MobilePlatform,
): Layer.Layer<CallServices> =>
  callLayer({
    audio: platform.callAudio,
    apiBaseUrl: () => platform.serverEventsDeps.apiBaseUrl,
  });

/**
 * The servers a link may point at to open in the app: the one in use, then
 * the rest of the directory's list.
 */
export const serverBasesOf = (platform: MobilePlatform) => (): string[] => {
  const current = platform.serverEventsDeps.apiBaseUrl;
  const rest = platform.directory?.servers() ?? [];
  return [current, ...rest.filter((b) => b !== current)];
};

/**
 * Boots the app actor and its iOS Native renderer (`startIosNativeRuntime`)
 * over the mobile platform (`KVStorage`, `SSEModule`, `Signer`).
 */
export const bootMobileApp = async (
  options?: PlatformOptions,
): Promise<IosNativeRuntimeHandle> => {
  const platform = await initPlatform(options);
  const layer = createMobileAppLayer(platform);
  return startIosNativeRuntime({
    layer,
    callLayer: createMobileCallLayer(platform),
    serverBases: serverBasesOf(platform),
  });
};
