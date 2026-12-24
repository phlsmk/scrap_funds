// Entry point for `node --test tests/unit/`.
//
// Node 22 treats a directory argument to --test as a module path, which
// resolves to this file. Each suite is then run in its own Node process (the
// suites stub globals, switch time zones and fake timers, so they must not
// share one), and its result is reported as one test here.
//
// For the full per-test output run the suites directly:
//   node --test "tests/unit/*.test.mjs"

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const suites = readdirSync(here)
  .filter((f) => f.endsWith('.test.mjs'))
  .sort();

function run(file) {
  // a clean environment: the child must act as a top-level test run, not as a worker of this one
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return new Promise((resolve, reject) => {
    const args = ['--test', '--test-reporter=tap', '--test-timeout=120000', join(here, file)];
    const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out }));
  });
}

const count = (out, key) => Number((new RegExp(`^# ${key} (\\d+)$`, 'm').exec(out) || [0, 0])[1]);

test('there are unit suites to run', () => assert.ok(suites.length > 0, 'no *.test.mjs files in ' + here));

for (const file of suites) {
  test(file, async (t) => {
    const { code, out } = await run(file);
    const summary = { tests: count(out, 'tests'), pass: count(out, 'pass'), fail: count(out, 'fail'), todo: count(out, 'todo'), skipped: count(out, 'skipped') };
    t.diagnostic(`${file}: ${summary.tests} tests, ${summary.pass} passed, ${summary.fail} failed, ${summary.todo} todo (known app bugs), ${summary.skipped} skipped`);
    if (code !== 0 || summary.fail > 0) {
      // show the failing tests of the suite, not the whole transcript
      const failures = out
        .split('\n')
        .filter((line) => /^\s*not ok /.test(line) && !/# TODO/.test(line))
        .map((line) => line.trim());
      assert.fail(`${file} failed (exit code ${code}):\n${failures.join('\n') || out.slice(-4000)}\n\nRun it alone for details: node --test ${join('tests/unit', file)}`);
    }
    assert.ok(summary.tests > 0, `${file} ran no tests`);
  });
}
