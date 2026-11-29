/**
 * Thread names: what the user and Laika call an agent thread, and the
 * `#hashtag` that points at it (packages/server/docs/agent-threads.md).
 *
 * A name is lowercase letters a–z, digits 0–9 and single dashes between
 * them, at most {@link THREAD_NAME_MAX} characters: `trip-plan`, `nas-2027`.
 * Names are unique across every thread the log has, ended ones included, so a
 * hashtag always means one thread. Matching is case-insensitive: `#Trip-Plan`
 * is `trip-plan`.
 *
 * Shared by the server (validation, routing) and the clients (rendering
 * hashtags), so both read a message the same way.
 */

export const THREAD_NAME_MAX = 40;

/** A valid thread name: `a-z0-9`, dashes only between them. */
export const THREAD_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Digits alone (`#1`, `#2027`) are an issue number or a year, not a thread. */
const hasLetter = (name: string): boolean => /[a-z]/.test(name);

export const isThreadName = (name: string): boolean =>
  name.length <= THREAD_NAME_MAX && THREAD_NAME_RE.test(name) && hasLetter(name);

/** Lowercase, and nothing else: `#Trip-Plan` → `trip-plan`. */
export const normalizeThreadName = (name: string): string =>
  name.trim().replace(/^#/, "").toLowerCase();

/**
 * A valid name made from free text (a title): accents dropped, anything else
 * becomes a dash, cut to {@link THREAD_NAME_MAX}. Empty text gives `thread`.
 */
export const slugifyThreadName = (text: string): string => {
  const slug = text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, THREAD_NAME_MAX)
    .replace(/-+$/g, "");
  if (!slug) return "thread";
  return hasLetter(slug) ? slug : `thread-${slug}`.slice(0, THREAD_NAME_MAX);
};

/**
 * `base`, or `base-2`, `base-3`… : the first one `taken` doesn't hold, still
 * within {@link THREAD_NAME_MAX}.
 */
export const uniqueThreadName = (
  base: string,
  taken: ReadonlySet<string>,
): string => {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const head = base
      .slice(0, THREAD_NAME_MAX - suffix.length)
      .replace(/-+$/g, "");
    const candidate = `${head}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
};

/**
 * Names for threads started before names existed (no `name` on their
 * ThreadStartedEvent): the title slugified, made unique in start order.
 * Server and clients call this over the same events, in log order, so they
 * agree on every legacy name.
 */
export const assignThreadNames = (
  threads: ReadonlyArray<{
    readonly id: string;
    readonly name?: string;
    readonly title?: string;
  }>,
): ReadonlyMap<string, string> => {
  const taken = new Set<string>();
  for (const t of threads) if (t.name) taken.add(t.name);
  const names = new Map<string, string>();
  for (const t of threads) {
    if (t.name) {
      names.set(t.id, t.name);
      continue;
    }
    const name = uniqueThreadName(slugifyThreadName(t.title ?? ""), taken);
    taken.add(name);
    names.set(t.id, name);
  }
  return names;
};

/** A `#name` in text: start of text or after a non-word, non-`/&` char. */
const HASHTAG_RE = /(^|[^\w/&#])#([a-z0-9]+(?:-[a-z0-9]+)*)(?![\w-])/gi;

export interface ThreadHashtag {
  /** Normalized: lowercase. */
  readonly name: string;
  /** Where the `#` is in the text. */
  readonly index: number;
  /** Length of `#name` as written. */
  readonly length: number;
}

/**
 * Every `#name` in `text`, in order, normalized. Only syntax: whether a
 * thread has that name is the caller's question. Too-long names are skipped.
 */
export const parseThreadHashtags = (text: string): ThreadHashtag[] => {
  const tags: ThreadHashtag[] = [];
  for (const m of text.matchAll(HASHTAG_RE)) {
    const name = m[2]!.toLowerCase();
    if (name.length > THREAD_NAME_MAX || !hasLetter(name)) continue;
    tags.push({
      name,
      index: (m.index ?? 0) + m[1]!.length,
      length: m[2]!.length + 1,
    });
  }
  return tags;
};
