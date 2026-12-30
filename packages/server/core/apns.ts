import * as crypto from "node:crypto";
import * as http2 from "node:http2";

/**
 * Minimal APNs HTTP/2 client — token-based auth (ES256 provider token signed
 * with a .p8 key from the Apple Developer portal), zero dependencies. Used by
 * `push.service.ts` to fan notifications out to iOS device tokens registered
 * by the LaikaIOS shell, alongside the existing web-push path.
 */

export interface ApnsConfig {
  teamId: string;
  keyId: string;
  /** Contents of the AuthKey_<keyId>.p8 file (PKCS#8 PEM). */
  privateKeyPem: string;
  /** The app's bundle id (`apns-topic` header). */
  topic: string;
  /** `api.sandbox.push.apple.com` (dev/Xcode builds) or `api.push.apple.com`. */
  host: string;
}

export interface ApnsSendResult {
  status: number;
  /** Apple's error `reason` string on non-200 (e.g. `BadDeviceToken`). */
  reason?: string;
}

/** Result statuses/reasons that mean the token is dead — drop the subscription. */
export const isApnsTokenGone = (result: ApnsSendResult): boolean =>
  result.status === 410 ||
  result.reason === "BadDeviceToken" ||
  result.reason === "Unregistered" ||
  result.reason === "DeviceTokenNotForTopic";

const b64url = (input: string | Buffer): string =>
  Buffer.from(input).toString("base64url");

// Apple requires provider tokens be reused for 20–60 minutes (signing on every
// request gets rejected as TooManyProviderTokenUpdates). Cache and re-sign
// after 45 minutes.
const TOKEN_TTL_MS = 45 * 60 * 1000;
let cachedToken: { jwt: string; issuedAt: number; key: string } | null = null;

const providerToken = (cfg: ApnsConfig): string => {
  const cacheKey = `${cfg.teamId}/${cfg.keyId}`;
  const now = Date.now();
  if (
    cachedToken &&
    cachedToken.key === cacheKey &&
    now - cachedToken.issuedAt < TOKEN_TTL_MS
  ) {
    return cachedToken.jwt;
  }
  const header = b64url(JSON.stringify({ alg: "ES256", kid: cfg.keyId }));
  const payload = b64url(
    JSON.stringify({ iss: cfg.teamId, iat: Math.floor(now / 1000) }),
  );
  const signature = crypto
    .sign("sha256", Buffer.from(`${header}.${payload}`), {
      key: crypto.createPrivateKey(cfg.privateKeyPem),
      dsaEncoding: "ieee-p1363", // JWT ES256 wants raw r||s, not DER
    })
    .toString("base64url");
  const jwt = `${header}.${payload}.${signature}`;
  cachedToken = { jwt, issuedAt: now, key: cacheKey };
  return jwt;
};

/** An alert: what the user sees on the lock screen. */
export interface ApnsAlert {
  title: string;
  body: string;
  /** `aps.category`: the notification's buttons, registered by the app. */
  category?: string;
  data?: Record<string, unknown>;
  /** `apns-collapse-id`: the message id, so a resend replaces, never doubles. */
  collapseId?: string;
  /** `aps.thread-id`: groups notifications (the main conversation, or a thread). */
  threadId?: string;
  /** `aps.interruption-level: "time-sensitive"`: a message that waits for an answer. */
  timeSensitive?: boolean;
  /** `apns-expiration`, epoch ms: past it, APNs drops an undelivered push. */
  expiresAt?: number;
}

/**
 * A background push (`content-available`): no alert, no sound, the app
 * wakes for a few seconds to act on `data` (a withdraw). Apple wants push
 * type `background` and priority 5 for it, and may throttle or drop it.
 */
export interface ApnsBackground {
  background: true;
  data: Record<string, unknown>;
}

export type ApnsPayload = ApnsAlert | ApnsBackground;

const isBackground = (payload: ApnsPayload): payload is ApnsBackground =>
  "background" in payload && payload.background === true;

/** The JSON body APNs gets: an alert, or a silent `content-available` push. */
export const apnsBody = (payload: ApnsPayload): Record<string, unknown> => {
  if (isBackground(payload)) return { aps: { "content-available": 1 }, data: payload.data };
  return {
    aps: {
      alert: { title: payload.title, body: payload.body },
      sound: "default",
      ...(payload.category ? { category: payload.category } : {}),
      ...(payload.threadId ? { "thread-id": payload.threadId } : {}),
      ...(payload.timeSensitive ? { "interruption-level": "time-sensitive" } : {}),
    },
    ...(payload.data ? { data: payload.data } : {}),
  };
};

/** The APNs headers of a request, auth and path aside. */
export const apnsHeaders = (topic: string, payload: ApnsPayload): Record<string, string> => {
  if (isBackground(payload)) {
    return { "apns-topic": topic, "apns-push-type": "background", "apns-priority": "5" };
  }
  return {
    "apns-topic": topic,
    "apns-push-type": "alert",
    "apns-priority": "10",
    ...(payload.collapseId ? { "apns-collapse-id": payload.collapseId } : {}),
    ...(payload.expiresAt !== undefined
      ? { "apns-expiration": String(Math.max(0, Math.floor(payload.expiresAt / 1000))) }
      : {}),
  };
};

/**
 * POST one notification to `/3/device/<token>`. Resolves with Apple's
 * status (200 = delivered to APNs); rejects only on transport-level failures.
 */
export const sendApnsNotification = (
  cfg: ApnsConfig,
  deviceToken: string,
  payload: ApnsPayload,
): Promise<ApnsSendResult> =>
  new Promise((resolve, reject) => {
    const body = JSON.stringify(apnsBody(payload));

    const session = http2.connect(`https://${cfg.host}`);
    session.on("error", (err) => {
      session.close();
      reject(err);
    });

    const req = session.request({
      ":method": "POST",
      ":path": `/3/device/${deviceToken}`,
      authorization: `bearer ${providerToken(cfg)}`,
      ...apnsHeaders(cfg.topic, payload),
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
    });

    let status = 0;
    req.on("response", (headers) => {
      status = Number(headers[":status"] ?? 0);
    });

    let responseBody = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      responseBody += chunk;
    });
    req.on("end", () => {
      session.close();
      let reason: string | undefined;
      try {
        reason = (JSON.parse(responseBody) as { reason?: string }).reason;
      } catch {
        /* 200s have an empty body */
      }
      resolve({ status, reason });
    });
    req.on("error", (err) => {
      session.close();
      reject(err);
    });

    req.end(body);
  });
