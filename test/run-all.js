import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const suites = [
  'decoder.test.js',
  'criticalCutoffs.test.js',
  'dispatch.test.js',
  'worker.test.js',
  'perf.test.js',
  'e2e.test.js',
];

let failed = 0;
for (const suite of suites) {
  console.log(`\n=== ${suite} ===`);
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(here, suite)], { stdio: 'inherit' });
    child.on('exit', resolve);
  });
  if (code !== 0) failed++;
}

if (failed > 0) {
  console.error(`\n${failed} suite(s) failed`);
  process.exitCode = 1;
} else {
  console.log('\nall suites passed');
}
