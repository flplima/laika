/**
 * Writes `DesignTokens.swift`, the `Gruvbox` palette and the Paper Mono face
 * names, from `@laika/client/design/tokens.css`.
 *
 * The `--laika-*` colours listed in `SWIFT_COLORS` become a SwiftUI `Color`
 * (`Gruvbox.bubbleDim`), those in `SWIFT_PLATFORM_COLORS` also a platform
 * colour (`Gruvbox.uiForeground`, a `UIColor` or `NSColor`); the others are
 * web-only. Every `@font-face` becomes a PostScript name (`Gruvbox.paperMonoSemiBold`),
 * which is also the name of its bundled `Fonts/*.ttf`. The font stack
 * (`--laika-font-mono`) is CSS-only. Any other token the generator can't
 * read throws, so a new kind of token needs a decision here.
 */

interface Rgba {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

interface ColorToken {
  readonly name: string;
  readonly css: string;
  readonly rgba: Rgba;
  readonly comment: string | undefined;
  /** The comment above the token's group, if it starts one. */
  readonly group: string | undefined;
}

interface FontFace {
  readonly family: string;
  readonly weight: number;
  readonly postScriptName: string;
}

const fail = (message: string): never => {
  throw new Error(`swift-tokens.gen: ${message}`);
};

/** CSS-only tokens, which Swift has no use for. */
const CSS_ONLY = new Set(['font-mono']);

/**
 * The colours Swift uses, by CSS name. A colour the app starts using goes
 * here; one listed but missing from `tokens.css` fails the generator.
 */
export const SWIFT_COLORS: ReadonlySet<string> = new Set([
  'background',
  'composer',
  'surface',
  'bubble',
  'bubble-dim',
  'line',
  'muted',
  'foreground',
  'primary',
  'positive',
  'negative',
  'info',
  'warning',
]);

/** The colours Swift also needs as a `UIColor` / `NSColor`. */
export const SWIFT_PLATFORM_COLORS: ReadonlySet<string> = new Set([
  'background',
  'composer',
  'muted',
  'foreground',
  'primary',
]);

const camel = (kebab: string): string =>
  kebab.replace(/[-_]([a-zA-Z0-9])/g, (_, c: string) => c.toUpperCase());

const lowerFirst = (s: string): string =>
  s.charAt(0).toLowerCase() + s.slice(1);

const upperFirst = (s: string): string =>
  s.charAt(0).toUpperCase() + s.slice(1);

const parseColor = (value: string, where: string): Rgba => {
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) {
    const n = parseInt(hex[1]!, 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
  }
  const rgba =
    /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d*\.?\d+)\s*\)$/.exec(
      value,
    );
  if (rgba) {
    return {
      r: Number(rgba[1]),
      g: Number(rgba[2]),
      b: Number(rgba[3]),
      a: Number(rgba[4]),
    };
  }
  return fail(`${where}: "${value}" is not a #rrggbb or rgba() colour`);
};

/** A group comment's title: its first line up to the first full stop, without `──` rules. */
const commentTitle = (comment: string): string => {
  const line = (comment.trim().split('\n')[0] ?? '').replace(/─+/g, '').trim();
  const dot = line.indexOf('. ');
  return dot === -1 ? line : line.slice(0, dot + 1);
};

export const parseTokensCss = (
  css: string,
): { readonly colors: ColorToken[]; readonly fonts: FontFace[] } => {
  const fonts: FontFace[] = [];
  for (const face of css.matchAll(/@font-face\s*\{([^}]*)\}/g)) {
    const body = face[1]!;
    const family = /font-family:\s*"([^"]+)"/.exec(body)?.[1];
    const weight = /font-weight:\s*(\d+)/.exec(body)?.[1];
    const file = /src:\s*url\("?[^")]*\/([^/")]+)\.[a-z0-9]+"?\)/.exec(
      body,
    )?.[1];
    if (!family || !weight || !file) {
      fail(`can't read @font-face { ${body.trim()} }`);
    }
    fonts.push({
      family: family!,
      weight: Number(weight),
      postScriptName: file!,
    });
  }

  const root = /:root\s*\{([\s\S]*)\}/.exec(css)?.[1] ?? fail('no :root block');
  const colors: ColorToken[] = [];
  let group: string | undefined;
  // A declaration (with its trailing same-line comment), or a comment alone.
  const item =
    /--laika-([a-z0-9-]+)\s*:\s*([^;]+);(?:[ \t]*\/\*\s*([\s\S]*?)\s*\*\/)?|\/\*([\s\S]*?)\*\//g;
  for (const m of root.matchAll(item)) {
    if (m[4] !== undefined) {
      group = commentTitle(m[4]);
      continue;
    }
    const name = m[1]!;
    const value = m[2]!.replace(/\s+/g, ' ').trim();
    if (CSS_ONLY.has(name)) continue;
    colors.push({
      name,
      css: value,
      rgba: parseColor(value, `--laika-${name}`),
      comment: m[3]?.replace(/\s+/g, ' '),
      group,
    });
    group = undefined;
  }
  return { colors, fonts };
};

const channel = (n: number): string => `${n}.0 / 255.0`;

const alpha = (a: number): string =>
  Number.isInteger(a) ? `${a}.0` : String(a);

const rgbArgs = ({ r, g, b }: Rgba): string =>
  `red: ${channel(r)}, green: ${channel(g)}, blue: ${channel(b)}`;

export const swiftColor = (rgba: Rgba): string =>
  rgba.a === 1
    ? `Color(${rgbArgs(rgba)})`
    : `Color(${rgbArgs(rgba)}).opacity(${alpha(rgba.a)})`;

export const swiftPlatformColor = (rgba: Rgba): string =>
  `LaikaPlatformColor(${rgbArgs(rgba)}, alpha: ${alpha(rgba.a)})`;

const IND = '    ';

export const generateDesignTokensSwift = (options: {
  readonly css: string;
  readonly header: ReadonlyArray<string>;
}): string => {
  const parsed = parseTokensCss(options.css);
  const { fonts } = parsed;
  const cssNames = new Set(parsed.colors.map((c) => c.name));
  for (const name of [...SWIFT_COLORS, ...SWIFT_PLATFORM_COLORS]) {
    if (!cssNames.has(name)) fail(`--laika-${name} is listed for Swift but not in tokens.css`);
  }
  // Keep each group's heading on the first colour Swift keeps from it.
  const colors: ColorToken[] = [];
  let pendingGroup: string | undefined;
  for (const c of parsed.colors) {
    if (c.group) pendingGroup = c.group;
    if (!SWIFT_COLORS.has(c.name)) continue;
    colors.push({ ...c, group: pendingGroup });
    pendingGroup = undefined;
  }
  if (colors.length === 0) fail('no colour tokens');
  const families = new Set(fonts.map((f) => f.family));
  if (families.size !== 1) {
    fail(`expected one @font-face family, found [${[...families].join(', ')}]`);
  }

  const lines: string[] = [
    ...options.header,
    '',
    'import SwiftUI',
    '#if canImport(UIKit)',
    'import UIKit',
    '#elseif canImport(AppKit)',
    'import AppKit',
    '#endif',
    '',
    'public enum Gruvbox {',
  ];
  for (const c of colors) {
    if (c.group) {
      if (lines[lines.length - 1] !== 'public enum Gruvbox {') lines.push('');
      lines.push(`${IND}// ${c.group}`);
    }
    const comment = c.comment ? `${c.css} ${c.comment}` : c.css;
    lines.push(
      `${IND}public static let ${camel(c.name)} = ${swiftColor(c.rgba)} // ${comment}`,
    );
  }

  lines.push(
    '',
    `${IND}// Platform equivalents for UITextView / NSTextView / VisualEffectView / HostingController`,
  );
  for (const c of parsed.colors.filter((t) => SWIFT_PLATFORM_COLORS.has(t.name))) {
    lines.push(
      `${IND}public static let ui${upperFirst(camel(c.name))} = ${swiftPlatformColor(c.rgba)}`,
    );
  }

  const [family] = families;
  lines.push(
    '',
    `${IND}// "${family}" (\`@font-face\`): PostScript names, also the bundled Fonts/<name>.ttf`,
  );
  const fontConst = (f: FontFace) => lowerFirst(camel(f.postScriptName));
  for (const f of fonts) {
    lines.push(
      `${IND}public static let ${fontConst(f)} = ${JSON.stringify(f.postScriptName)} // font-weight: ${f.weight}`,
    );
  }
  lines.push(
    `${IND}public static let bundledFontNames = [${fonts.map(fontConst).join(', ')}]`,
    '}',
    '',
  );
  return lines.join('\n');
};
