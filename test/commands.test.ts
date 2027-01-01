import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { commandsFor } from '../src/commands.ts';
import { repo } from './helpers.ts';

test('Go tests at the top of a module run in that folder', async (t) => {
  const { root, project } = await repo(t, {
    'go.mod': 'module example.com/top\n\ngo 1.22\n',
    'top.go': 'package top\n\nfunc One() int { return 1 }\n',
    'top_test.go': 'package top\n\nimport "testing"\n\nfunc TestOne(t *testing.T) { One() }\n',
    'deep/go.mod': 'module example.com/deep\n\ngo 1.22\n',
    'deep/deep.go': 'package deep\n\nfunc Two() int { return 2 }\n',
    'deep/deep_test.go': 'package deep\n\nimport "testing"\n\nfunc TestTwo(t *testing.T) { Two() }\n'
  });
  const tests = (await project.facts()).nodes.filter((n) => n.kind === 'test');
  assert.deepEqual(commandsFor(root, tests).sort(), ["(cd deep && go test . -run '^(TestTwo)$')", "go test . -run '^(TestOne)$'"]);
});

test('Go benchmarks are asked for by name, because "go test" skips them otherwise', async (t) => {
  const { root, project } = await repo(t, {
    'go.mod': 'module example.com/fast\n\ngo 1.22\n',
    'fast.go': 'package fast\n\nfunc Sum(n int) int { return n + 1 }\n\nfunc Slow(n int) int { return n * 2 }\n',
    'fast_test.go': 'package fast\n\nimport "testing"\n\nfunc TestSum(t *testing.T) { Sum(1) }\n\nfunc BenchmarkSum(b *testing.B) { for i := 0; i < b.N; i++ { Sum(i) } }\n\nfunc BenchmarkSlow(b *testing.B) { for i := 0; i < b.N; i++ { Slow(i) } }\n'
  });
  assert.deepEqual((await project.whatIf(['fast.go#Sum'])).commands, ["go test . -run '^(TestSum)$' -bench '^(BenchmarkSum)$' -benchtime 1x"]);
  const slow = (await project.whatIf(['fast.go#Slow'])).commands;
  assert.deepEqual(slow, ["go test . -run '^$' -bench '^(BenchmarkSlow)$' -benchtime 1x"]);
  const ran = spawnSync(slow[0]!, { cwd: root, shell: true, encoding: 'utf8' });
  assert.match(ran.stdout, /BenchmarkSlow\S*\s+1\s/, ran.stdout + ran.stderr);
});

test('JavaScript tests run with the runner their package names, or the one installed at the top of a workspace', async (t) => {
  const TEST = "import { test } from 'vitest';\ntest('adds', () => {});\n";
  const { root, project } = await repo(t, {
    'package.json': '{ "workspaces": ["packages/*"], "devDependencies": { "vitest": "^3.0.0" } }',
    'packages/app/package.json': '{ "name": "app" }',
    'packages/app/test/app.test.ts': TEST,
    'packages/old/package.json': '{ "name": "old", "devDependencies": { "jest": "^29.0.0" } }',
    'packages/old/old.test.js': "test('old', () => {});\n",
    'packages/older/package.json': '{ "name": "older", "scripts": { "test": "mocha" }, "devDependencies": { "mocha": "^10.0.0" } }',
    'packages/older/test/older.test.js': "describe('older', () => { it('works', () => {}); });\n",
    'packages/small/package.json': '{ "name": "small", "devDependencies": { "ava": "^6.0.0" } }',
    'packages/small/small.test.js': "import test from 'ava';\ntest('small', (t) => { t.pass(); });\n",
    'tools/plain.test.ts': "import { test } from 'node:test';\ntest('plain', () => {});\n"
  });
  const tests = (await project.facts()).nodes.filter((n) => n.kind === 'test');
  assert.deepEqual(commandsFor(root, tests).sort(), [
    '(cd packages/app && npx vitest run test/app.test.ts)', '(cd packages/old && npx jest --runTestsByPath old.test.js)', '(cd packages/older && npx mocha test/older.test.js)',
    '(cd packages/small && npx ava small.test.js)', 'node --test tools/plain.test.ts'
  ]);
});

test('Node tests are run with the options the package\'s own test script needs to load them', async (t) => {
  const TEST = "import { test } from 'node:test';\ntest('adds', () => {});\n";
  const { root, project } = await repo(t, {
    'package.json': JSON.stringify({ scripts: { test: "tsc && node --import tsx --test --test-timeout=60000 --test-name-pattern slow --watch 'test/*.test.ts'" } }),
    'test/app.test.ts': TEST,
    'old/package.json': JSON.stringify({ scripts: { test: 'node -r ./setup.js --env-file=.env --test' } }),
    'old/app.test.js': TEST,
    'bare/package.json': '{ "scripts": { "test": "node scripts/check.js" } }',
    'bare/app.test.js': TEST,
    'tsx/package.json': '{ "scripts": { "test": "cross-env TZ=UTC NODE_ENV=test tsx --test --no-warnings" } }',
    'tsx/app.test.ts': TEST,
    'broken/package.json': '{ "scripts": ',
    'broken/app.test.js': TEST
  });
  const tests = (await project.facts()).nodes.filter((n) => n.kind === 'test');
  assert.deepEqual(commandsFor(root, tests).sort(), [
    '(cd bare && node --test app.test.js)',
    '(cd broken && node --test app.test.js)',
    '(cd old && node --test -r ./setup.js --env-file=.env app.test.js)',
    '(cd tsx && TZ=UTC NODE_ENV=test npx tsx --test --no-warnings app.test.ts)',
    'node --test --import tsx --test-timeout=60000 test/app.test.ts'
  ]);
});

test('Python tests written for unittest run without pytest, where nothing says that pytest is used', async (t) => {
  const CASE = 'import unittest\nfrom beside import one\n\nclass AddTest(unittest.TestCase):\n    def test_one(self):\n        self.assertEqual(one(), 1)\n\n    def test_one_more(self):\n        self.fail("not picked")\n';
  const { root, project, write } = await repo(t, {
    'beside.py': 'def one():\n    return 1\n', 'test_top.py': CASE,
    'tool/setup.py': '', 'tool/tests/beside.py': 'def one():\n    return 1\n', 'tool/tests/test_add.py': CASE,
    'pack/setup.py': '', 'pack/tests/__init__.py': '', 'pack/tests/test_in.py': CASE.replace('from beside', 'from .beside'), 'pack/tests/beside.py': 'def one():\n    return 1\n'
  });
  const picked = async () => commandsFor(root, (await project.facts()).nodes.filter((n) => n.kind === 'test' && n.name.endsWith('test_one'))).sort();
  const commands = await picked();
  assert.deepEqual(commands, [
    '(cd pack && python3 -m unittest tests.test_in.AddTest.test_one)',
    "(cd tool && python3 -m unittest discover -s tests -p '*.py' '-k*test_add.AddTest.test_one')",
    'python3 -m unittest test_top.AddTest.test_one'
  ]);
  for (const c of commands) { const ran = spawnSync(c, { cwd: root, shell: true, encoding: 'utf8' }); assert.match(ran.stderr, /Ran 1 test in[^]*OK/, c + ran.stderr); }
  await write({ 'requirements-dev.txt': 'pytest==8.0\n' });
  assert.equal((await picked()).at(-1), 'python3 -m pytest test_top.py::AddTest::test_one');
  assert.ok((await picked()).every((c) => c.includes('pytest')), 'the top of the project speaks for its folders');
});

test('Django tests are found in tests.py and run through manage.py', async (t) => {
  const FILES = {
    'site/manage.py': 'import sys\nprint("ran", *sys.argv[1:])\n',
    'site/shop/__init__.py': '', 'site/shop/price.py': 'def tax(n):\n    return n * 2\n',
    'site/shop/tests.py': 'from django.test import TestCase\nfrom .price import tax\n\nclass TaxTest(TestCase):\n    def test_tax(self):\n        self.assertEqual(tax(1), 2)\n\nclass TestNothing:\n    def test_not_collected(self):\n        tax(1)\n'
  };
  const { root, project, write } = await repo(t, FILES);
  const picked = async () => (await project.whatIf(['site/shop/price.py#tax'])).commands;
  assert.deepEqual(await picked(), ['(cd site && python3 manage.py test shop.tests.TaxTest.test_tax)']);
  assert.equal(spawnSync((await picked())[0]!, { cwd: root, shell: true, encoding: 'utf8' }).stdout, 'ran test shop.tests.TaxTest.test_tax\n');
  await write({ 'site/pytest.ini': '[pytest]\nDJANGO_SETTINGS_MODULE = site.settings\n' });
  assert.deepEqual(await picked(), ['(cd site && python3 -m pytest shop/tests.py::TaxTest::test_tax)']);
});

test('a test in a folder with brackets in its name is really run', async (t) => {
  const { root, project } = await repo(t, {
    'app/[id]/page.test.mjs': "import { test } from 'node:test';\ntest('page', () => {});\n",
    'web/package.json': '{ "devDependencies": { "jest": "^29.0.0" } }', 'web/app/[id]/page.test.js': "test('page', () => {});\n"
  });
  const tests = (await project.facts()).nodes.filter((n) => n.kind === 'test');
  const commands = commandsFor(root, tests).sort();
  assert.deepEqual(commands, ["(cd web && npx jest --runTestsByPath 'app/[id]/page.test.js')", "node --test 'app/[[]id]/page.test.mjs'"]);
  const ran = spawnSync(commands[1]!, { cwd: root, shell: true, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
  assert.match(ran.stdout, /pass 1\b/, ran.stdout + ran.stderr);
});

test('a test file is run with the runner it imports, whatever else the package uses', async (t) => {
  const using = (from: string): string => `import { test } from '${from}';\ntest('works', () => {});\n`;
  const { root, project } = await repo(t, {
    'package.json': '{ "devDependencies": { "vitest": "^3.0.0", "@playwright/test": "^1.50.0" } }',
    'src/unit.test.ts': using('vitest'), 'e2e/(shop)/buy.spec.ts': using('@playwright/test'), 'src/plain.test.ts': using('node:test'),
    'src/bun.test.ts': using('bun:test'), 'src/global.test.ts': "test('works', () => {});\n"
  });
  const tests = (await project.facts()).nodes.filter((n) => n.kind === 'test');
  assert.deepEqual(commandsFor(root, tests).sort(), ['bun test ./src/bun.test.ts', 'node --test src/plain.test.ts', "npx playwright test 'e2e/\\(shop\\)/buy.spec.ts'", 'npx vitest run src/global.test.ts src/unit.test.ts']);
});

test('a package that only tests with Bun or Playwright gets that runner, even for files that do not import it', async (t) => {
  const { root, project } = await repo(t, {
    'bun/package.json': '{ "scripts": { "test": "bun test" } }', 'bun/a.test.ts': "test('a', () => {});\n",
    'e2e/package.json': '{ "devDependencies": { "@playwright/test": "^1.50.0" } }', 'e2e/a.spec.ts': "import { test } from './fixtures';\ntest('a', () => {});\n"
  });
  const tests = (await project.facts()).nodes.filter((n) => n.kind === 'test');
  assert.deepEqual(commandsFor(root, tests).sort(), ['(cd bun && bun test ./a.test.ts)', '(cd e2e && npx playwright test a.spec.ts)']);
});

test('Python tests run in the virtual environment of their project, or the one it shares further up', async (t) => {
  const TEST = 'def test_a():\n    pass\n';
  const { root, project, write } = await repo(t, {
    '.gitignore': '.venv\n', 'conftest.py': '',
    'services/api/pyproject.toml': '[project]\n', 'services/api/test_api.py': TEST, 'services/own/pyproject.toml': '[project]\n', 'services/own/test_own.py': TEST
  });
  const tests = (await project.facts()).nodes.filter((n) => n.kind === 'test');
  assert.deepEqual(commandsFor(root, tests), ['(cd services/api && python3 -m pytest test_api.py::test_a)', '(cd services/own && python3 -m pytest test_own.py::test_a)']);
  await write({ '.venv/bin/python': '', 'services/own/.venv/bin/python': '' });
  assert.deepEqual(commandsFor(root, tests), ['(cd services/api && ../../.venv/bin/python -m pytest test_api.py::test_a)', '(cd services/own && .venv/bin/python -m pytest test_own.py::test_a)']);
});

test('Python tests run through uv, Poetry or Pipenv where one of them keeps the environment', async (t) => {
  const files = Object.fromEntries([['a', 'uv.lock'], ['b', 'poetry.lock'], ['c', 'Pipfile.lock']].flatMap(([dir, lock]) => [[`${dir}/pyproject.toml`, '[project]\n'], [`${dir}/${lock}`, ''], [`${dir}/test_x.py`, 'import pytest\n\ndef test_x():\n    pass\n']]));
  const { root, project } = await repo(t, files);
  const tests = (await project.facts()).nodes.filter((n) => n.kind === 'test');
  assert.deepEqual(commandsFor(root, tests), ['uv', 'poetry', 'pipenv'].map((tool, i) => `(cd ${'abc'[i]} && ${tool} run python -m pytest test_x.py::test_x)`));
});
