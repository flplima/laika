/**
 * Build stamps inlined at bundle build time (bin/ios-bundle).
 *
 * Read as the bare member expression `process.env.X` inside try/catch: that is
 * the exact shape `define` rewrites into a string literal, so the built bundle
 * has no `process` reference here at all. A `typeof process` guard or
 * `process.env?.X` would NOT be rewritten and would silently read undefined on
 * the device — which is how the old BUILD_TIMESTAMP ended up meaning "now".
 * Outside a build (vitest, node) the reads fall through to the defaults.
 */

const read = (get: () => string | undefined, fallback: string): string => {
  try {
    return get() || fallback;
  } catch {
    return fallback;
  }
};

/** `git describe --always --dirty` at build time, e.g. "3acc646-dirty". */
export const BUILD_ID = read(() => process.env.LAIKA_BUILD_ID, 'dev');

/** UTC "YYYY-MM-DD HH:MM" the bundle was built. */
export const BUILD_TIME = read(
  () => process.env.BUILD_TIMESTAMP,
  new Date().toISOString().replace('T', ' ').substring(0, 16),
);
