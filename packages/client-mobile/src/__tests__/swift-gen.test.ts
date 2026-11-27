// The generated Swift files are committed (Xcode and bin/macos-app compile
// them as they are), so they must match what their sources generate today.
// A failure here means: run `npm run gen:swift` and commit the result.
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { REPO_ROOT, swiftOutputs } from '../../scripts/swift-gen.outputs';
import { parseTokensCss } from '../../scripts/swift-tokens.gen';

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
});
