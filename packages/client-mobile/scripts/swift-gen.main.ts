/**
 * `npm run gen:swift`: writes the generated Swift files (see
 * `swift-gen.outputs.ts`). `--check` writes nothing and exits 1 when a
 * committed file is stale.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { REPO_ROOT, swiftOutputs } from './swift-gen.outputs';

const check = process.argv.includes('--check');
let stale = 0;
for (const { path, contents } of swiftOutputs()) {
  const rel = relative(REPO_ROOT, path);
  const current = existsSync(path) ? readFileSync(path, 'utf8') : null;
  if (current === contents) {
    console.log(`  unchanged ${rel}`);
  } else if (check) {
    stale++;
    console.error(`✗ stale ${rel} (run npm run gen:swift)`);
  } else {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
    console.log(`✓ wrote ${rel}`);
  }
}
if (stale > 0) process.exit(1);
