#!/usr/bin/env node
// Replays the parity fixture export_web.py wrote through the sandbox's policy
// reader: the same observations must give the same actions to float32
// precision, or the browser is not running the network that was trained.
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPolicy } from '../sim/js/policy.js';

const dir = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'sim', 'policy');   // optional: another policy dir
if (!existsSync(join(dir, 'policy.json'))) {
  console.log('no policy exported (sim/policy/policy.json missing) — nothing to check');
  process.exit(0);
}
const manifest = JSON.parse(readFileSync(join(dir, 'policy.json'), 'utf8'));
const blob = readFileSync(join(dir, 'policy.bin'));
const weights = new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4);
const policy = buildPolicy(manifest, weights);
const fixture = JSON.parse(readFileSync(join(dir, 'fixture.json'), 'utf8'));

let worst = 0;
for (const { obs, action } of fixture) {
  const got = policy(Float32Array.from(obs));
  for (let i = 0; i < action.length; i++) worst = Math.max(worst, Math.abs(got[i] - action[i]));
}
const ok = worst < 1e-4;
console.log(`${fixture.length} samples, worst action error ${worst.toExponential(2)} — ${ok ? 'policy.js matches the trained network' : 'MISMATCH'}`);
process.exit(ok ? 0 : 1);
