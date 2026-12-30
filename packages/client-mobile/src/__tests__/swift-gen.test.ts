// The generated Swift files are committed (Xcode and bin/macos-app compile
// them as they are), so they must match what their sources generate today.
// A failure here means: run `npm run gen:swift` and commit the result.
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { REPO_ROOT, swiftOutputs } from '../../scripts/swift-gen.outputs';
import { parseTokensCss } from '../../scripts/swift-tokens.gen';
import { generateNativeViewNodesSwift } from '../../scripts/swift-nodes.gen';
import { generateNotificationCategoriesSwift } from '../../scripts/swift-categories.gen';
import { APPROVAL_CATEGORY, PUSH_CATEGORIES } from '@laika/shared/push.categories';
import { Schema } from 'effect';

describe('generated Swift (npm run gen:swift)', () => {
  test.each(swiftOutputs().map((o) => [basename(o.path), o] as const))(
    '%s is up to date',
    (_, { path, contents }) => {
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe(contents);
    },
  );

  test('every @font-face has its bundled .ttf', () => {
    const css = readFileSync(
      join(REPO_ROOT, 'packages/client/design/tokens.css'),
      'utf8',
    );
    const { fonts } = parseTokensCss(css);
    expect(fonts.length).toBeGreaterThan(0);
    for (const { postScriptName } of fonts) {
      expect(
        existsSync(
          join(
            REPO_ROOT,
            `packages/client-mobile/ios/LaikaIOS/Fonts/${postScriptName}.ttf`,
          ),
        ),
      ).toBe(true);
    }
  });

  /** The source of one generated enum, from its declaration to its end. */
  const enumSource = (swift: string, name: string): string => {
    const start = swift.indexOf(`public indirect enum ${name}:`);
    expect(start).toBeGreaterThanOrEqual(0);
    const end = swift.indexOf('\n}\n', start);
    return swift.slice(start, end);
  };

  test('an unknown node tag and an unknown card part decode as `.unknown`, not a throw', () => {
    const nodes = swiftOutputs().find((o) => basename(o.path) === 'NativeViewNodes.swift')!;
    for (const name of ['IosNativeNode', 'NativeCardBodyPart']) {
      const source = enumSource(nodes.contents, name);
      expect(source).toContain('    case unknown\n');
      expect(source).toMatch(/default:\n\s+self = \.unknown\n/);
      expect(source).not.toContain('Unknown ' + name);
    }
  });

  test("a card's field from an older bundle (no `disabled`) is enabled", () => {
    const nodes = swiftOutputs().find((o) => basename(o.path) === 'NativeViewNodes.swift')!;
    const start = nodes.contents.indexOf('public struct NativeCardInput:');
    const source = nodes.contents.slice(start, nodes.contents.indexOf('\n}\n', start));
    expect(source).toContain('public let disabled: Bool');
    expect(source).toContain(
      'let disabled = (try? c.decode(Bool.self, forKey: .disabled)) ?? false',
    );
  });

  test('`unknownCase` adds a field-less case that every unknown tag decodes as', () => {
    const Shape = Schema.Union([
      Schema.Struct({ kind: Schema.tag('a'), n: Schema.Int }),
      Schema.Struct({ kind: Schema.tag('b') }),
    ]).annotate({ identifier: 'Shape', swiftEnum: { unknownCase: 'unknown' } });
    const swift = generateNativeViewNodesSwift({ types: [Shape], header: [] });
    expect(swift).toContain('    case a(n: Int)\n');
    expect(swift).toContain('    case unknown\n');
    expect(swift).toContain('        case "b":\n            self = .b\n');
    expect(swift).toContain('        default:\n            self = .unknown\n');
    // Without it, an unknown tag still throws.
    const strict = generateNativeViewNodesSwift({
      types: [Shape.annotate({ swiftEnum: {} })],
      header: [],
    });
    expect(strict).toContain('throw DecodingError.dataCorruptedError(');
  });

  test('every category of the table, with its actions, is in NotificationCategories.swift', () => {
    const swift = swiftOutputs().find(
      (o) => basename(o.path) === 'NotificationCategories.swift',
    )!.contents;
    for (const category of PUSH_CATEGORIES) {
      expect(swift).toContain(`id: ${JSON.stringify(category.id)},`);
      for (const a of category.actions) {
        expect(swift).toContain(
          [
            `id: ${JSON.stringify(a.actionId)},`,
            `role: ${JSON.stringify(a.role)},`,
            `title: ${JSON.stringify(a.title)},`,
            `foreground: ${a.foreground},`,
            `destructive: ${a.destructive}`,
          ].join('\n                    '),
        );
      }
    }
    expect(swift).toContain(`id: ${JSON.stringify(APPROVAL_CATEGORY)},`);
  });

  test('the same action id with two meanings fails the generator', () => {
    const [invite] = PUSH_CATEGORIES;
    const twisted = {
      id: 'OTHER',
      actions: [{ ...invite!.actions[0]!, title: 'Pick up' }],
    };
    expect(() =>
      generateNotificationCategoriesSwift({ categories: [invite!, twisted], header: [] }),
    ).toThrow(/differs between categories/);
    expect(() =>
      generateNotificationCategoriesSwift({ categories: [invite!, invite!], header: [] }),
    ).toThrow(/twice/);
  });
});
