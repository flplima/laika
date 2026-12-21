/**
 * The unified origin's path layout — one place, so dev and prod can't drift.
 *
 * A single host serves the whole stack. In dev that host is
 * `https://laika.dev.local` (portless fronts the app's ephemeral port, see
 * `bin/start`); in prod it's `PUBLIC_URL` — `https://laika.example.com`.
 * The paths are identical in both, which is the entire point: a link, a
 * `fetch("/api/…")`, or a bookmark works the same in either environment, and
 * nothing in a client bundle has to know a port number.
 */
export const MOUNT = {
  /**
   * @laika/client-web — the browser client (React). Holds the origin root in
   * both environments, so `https://laika.dev.local/` and
   * `https://laika.example.com/` are the same app.
   */
  web: "/",
  api: "/api",
  /** The live voice call: a WebSocket (http/routes/call.ts). */
  call: "/api/call",
  /**
   * @laika/robot — the robot body: the URDF model, the docs, and the 3D physics
   * sandbox. Served as plain static files from the package directory in dev and
   * from the staged copy in prod, with the SAME internal layout in both, because
   * the sandbox fetches its model at runtime with a relative
   * `../urdf/two_wheel_leg_robot.urdf`.
   */
  robot: "/robot",
  /**
   * Endpoints that must answer WITHOUT authentication:
   *   · `/public/mcp/callback` — OAuth redirect carrying a one-shot PKCE code.
   *   · any `/public/…` route a plugin serves (a webhook), which must verify
   *     its caller itself.
   */
  public: "/public",
} as const;

/**
 * Host headers the embedded Vite dev servers must accept.
 */
export const allowedHostsFor = (publicUrl: string): string[] => {
  const hosts = new Set<string>(["localhost", "127.0.0.1", "[::1]"]);
  try {
    const { hostname } = new URL(publicUrl);
    if (hostname) hosts.add(hostname);
  } catch {
    // PUBLIC_URL isn't a URL — fall back to the loopback defaults.
  }
  return [...hosts];
};

/** True when `pathname` is inside `mount` (exact match or a child path). */
export const isUnder = (pathname: string, mount: string): boolean =>
  pathname === mount || pathname.startsWith(`${mount}/`);

/** Strip a mount prefix, always returning a leading-slash path. */
export const stripMount = (pathname: string, mount: string): string => {
  const rest = pathname.slice(mount.length);
  return rest.startsWith("/") ? rest : `/${rest}`;
};
