'use strict';
// Entry point for `node --test tests/` (which is what `npm test` runs).
//
// Node 22 treats a directory given to --test as a module path, and a directory
// resolves to its index.js: this file. It runs the suites in their own Node
// processes and reports each as one test, with its counts and any failures.
//
// For per-test output run a suite directly:
//   node --test tests/unit/              (or "tests/unit/*.test.mjs")
//   node --test tests/mock-exchange.test.cjs
//   node --test tests/e2e.test.cjs

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');

const SUITES = [
  { name: 'unit tests (tests/unit/)', target: path.join(__dirname, 'unit') + path.sep, timeout: 10 * 60 * 1000 },
  { name: 'mock exchange self-tests (tests/mock-exchange.test.cjs)', target: path.join(__dirname, 'mock-exchange.test.cjs'), timeout: 2 * 60 * 1000 },
  { name: 'end-to-end tests (tests/e2e.test.cjs)', target: path.join(__dirname, 'e2e.test.cjs'), timeout: 20 * 60 * 1000 },
];

function run(target) {
  // the child is a test run of its own, not a worker of this one
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--test', '--test-reporter=tap', target], { env, cwd: path.resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out }));
  });
}

const count = (out, key) => Number((new RegExp(`^# ${key} (\\d+)$`, 'm').exec(out) || [0, 0])[1]);

for (const suite of SUITES) {
  test(suite.name, { timeout: suite.timeout }, async (t) => {
    const { code, out } = await run(suite.target);
    const n = { tests: count(out, 'tests'), pass: count(out, 'pass'), fail: count(out, 'fail'), todo: count(out, 'todo'), skipped: count(out, 'skipped') };
    t.diagnostic(`${n.tests} tests: ${n.pass} passed, ${n.fail} failed, ${n.todo} todo (known app bugs), ${n.skipped} skipped`);
    for (const line of out.split('\n')) {
      // name the known bugs, so they are not lost behind a green run
      if (/^\s*not ok .*# TODO/.test(line)) t.diagnostic('known bug: ' + line.trim().replace(/^not ok \d+ - /, ''));
    }
    if (code !== 0 || n.fail > 0) {
      const failures = out
        .split('\n')
        .filter((line) => /^\s*not ok /.test(line) && !/# TODO/.test(line))
        .map((line) => line.trim());
      assert.fail(`${suite.name} failed (exit code ${code}):\n${failures.join('\n') || out.slice(-4000)}\n\nFor details: node --test ${path.relative(process.cwd(), suite.target) || '.'}`);
    }
    assert.ok(n.tests > 0, `${suite.name} ran no tests`);
  });
}
