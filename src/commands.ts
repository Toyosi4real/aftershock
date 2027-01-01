import fs from 'node:fs';
import path from 'node:path';
import type { Node } from './types.ts';

const quote = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

/**
 * A test file as its runner takes it. Folders named after a page's address, such as `app/[id]`, are common, and Node reads the
 * brackets as a pattern, finds nothing and calls that a success. Jest does the same unless it is told that these are paths.
 */
function named(command: string, file: string): string {
  // Playwright takes an expression to search the paths with, and Bun part of a name unless it starts like a path.
  if (command === 'npx playwright test') return file.replace(/[[\](){}+*?^$|\\]/g, '\\$&');
  if (command === 'bun test') return `./${file}`;
  return command.includes(' --test') ? file.replace(/[[*?]/g, '[$&]') : file;
}

/** The nearest folder at or above a file that holds one of these files. */
function home(root: string, file: string, markers: string[]): string {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    if (markers.some((m) => fs.existsSync(path.join(root, dir, m)))) return dir;
    if (dir === '.') return '.';
  }
}

const ALONE = /^--(experimental-(strip|transform)-types|experimental-test-module-mocks|enable-source-maps|no-warnings|((import|require|loader|experimental-loader|env-file|env-file-if-exists|conditions|test-timeout|test-concurrency)=\S+))$/;
const SETTING = /^[A-Za-z_]\w*=[\w./:,@%+-]*$/;
const WITH_VALUE = /^(--import|--require|-r|--loader|--experimental-loader|--env-file|--env-file-if-exists|--conditions|-C)$/;

/**
 * Node's test runner, with what a package's own test script adds to make its tests load at all, such as `--import tsx`.
 * Without them the picked tests could fail for a reason that has nothing to do with the change.
 */
function nodeTest(packageJson: string): string {
  let script: unknown;
  try { script = (JSON.parse(packageJson) as { scripts?: { test?: unknown } }).scripts?.test; } catch { return 'node --test'; }
  const parts = typeof script === 'string' ? script.split(/&&|\|\||;/).map((part) => part.trim().split(/\s+/)) : [];
  // Settings for one command are written in front of it, as in `TZ=UTC node --test`, with cross-env where Windows has to read them too.
  const start = (w: string[]): number => w.findIndex((x) => x !== 'cross-env' && !SETTING.test(x));
  const words = parts.find((w) => ['node', 'tsx'].includes(w[start(w)] ?? '') && w.includes('--test'));
  if (!words) return 'node --test';
  const at = start(words);
  const kept: string[] = [];
  for (let i = at + 1; i < words.length; i++) {
    if (ALONE.test(words[i]!)) kept.push(words[i]!);
    else if (WITH_VALUE.test(words[i]!) && i + 1 < words.length) kept.push(words[i]!, words[++i]!);
  }
  const settings = words.slice(0, at).filter((w) => w !== 'cross-env');
  return [...settings, words[at] === 'tsx' ? 'npx tsx' : 'node', '--test', ...kept].join(' ');
}

/** The test runner a package names, or the one its workspace names further up, where shared tools are usually installed. */
function runner(root: string, dir: string): string {
  let plain = 'node --test';
  for (let at = dir; ; at = path.dirname(at)) {
    try {
      const text = fs.readFileSync(path.join(root, at, 'package.json'), 'utf8');
      if (/"vitest"/.test(text)) return 'npx vitest run';
      if (/"jest"/.test(text)) return 'npx jest --runTestsByPath';
      if (/"mocha"/.test(text)) return 'npx mocha';
      if (/"ava"/.test(text)) return 'npx ava';
      if (/"test(:\w+)?"\s*:\s*"[^"]*\bbun test\b/.test(text)) return 'bun test';
      if (/"@playwright\/test"/.test(text)) return 'npx playwright test';
      // Relative paths in the script are right only in the folder the script belongs to.
      if (at === dir) plain = nodeTest(text);
    } catch { /* no package.json */ }
    if (at === '.') return plain;
  }
}

/**
 * The runner a test file itself imports from. It goes before what the package names, since one package often has unit tests
 * for one runner and browser tests for another, and neither can run the other's.
 */
function importedRunner(root: string, dir: string, file: string): string | undefined {
  const found = [...read(path.join(root, file)).matchAll(/(?:\bfrom\s*|\brequire\(\s*)(['"])(@playwright\/test|bun:test|node:test|vitest|@jest\/globals|ava)\1/g)].map((m) => m[2]);
  if (found.includes('@playwright/test')) return 'npx playwright test';
  if (found.includes('bun:test')) return 'bun test';
  if (found.includes('vitest')) return 'npx vitest run';
  if (found.includes('@jest/globals')) return 'npx jest --runTestsByPath';
  if (found.includes('ava')) return 'npx ava';
  return found.includes('node:test') ? nodeTest(read(path.join(root, dir, 'package.json'))) : undefined;
}

const read = (file: string): string => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };

/** The Python that has a project's packages: from a virtual environment beside it or further up, as where several projects share one. */
function pythonFor(root: string, dir: string): string {
  for (let at = dir; ; at = path.posix.dirname(at)) {
    const own = ['.venv/bin/python', 'venv/bin/python'].find((f) => fs.existsSync(path.join(root, at, f)));
    if (own) return quote(path.posix.join(path.posix.relative(dir, at), own));
    // These keep the environment where only they can find it, until they are asked to run something in it.
    const manager = [['uv.lock', 'uv'], ['poetry.lock', 'poetry'], ['Pipfile.lock', 'pipenv']].find(([lock]) => fs.existsSync(path.join(root, at, lock!)));
    if (manager) return `${manager[1]} run python`;
    if (at === '.') return 'python3';
  }
}

/** Whether a Python project's files say anywhere that it uses pytest. */
function usesPytest(root: string, dir: string): boolean {
  return [...new Set([dir, '.'])].some((at) => {
    const folder = path.join(root, at);
    const names = fs.readdirSync(folder);
    return names.some((n) => n === 'pytest.ini' || n === 'conftest.py')
      || names.some((n) => /^(pyproject\.toml|setup\.(py|cfg)|tox\.ini|Pipfile|.*requirements.*\.(txt|in))$/.test(n) && /pytest/.test(read(path.join(folder, n))))
      || ['.venv', 'venv'].some((v) => fs.existsSync(path.join(folder, v, 'bin/pytest')));
  });
}

/** Whether these are all methods of a `TestCase`. Tests outside a class are only found by pytest. */
function writtenForUnittest(root: string, tests: Node[]): boolean {
  return [...new Set(tests.map((t) => t.file))].every((f) => { const text = read(path.join(root, f)); return /\bunittest\b|\bdjango\.test\b/.test(text) && !/\bpytest\b/.test(text); })
    && tests.every((t) => /^\w+\.\w+$/.test(t.name) && /^[\w/]+\.py$/.test(t.file));
}

/** The folder a test file's module name starts from: the first one up that is not a package. */
function packageRoot(root: string, file: string): string {
  let dir = path.posix.dirname(file);
  while (dir !== '.' && fs.existsSync(path.join(root, dir, '__init__.py'))) dir = path.posix.dirname(dir);
  return dir;
}

/** Commands that run only these tests. JavaScript tests run by file, the others by name. */
export function commandsFor(root: string, tests: Node[]): string[] {
  // Brackets keep the change of folder to one line, so several lines can be pasted together.
  const inside = (dir: string, command: string): string => (dir === '.' ? command : `(cd ${quote(dir)} && ${command})`);
  const groups = new Map<string, Set<string>>();
  const add = (dir: string, command: string, argument: string): void => {
    const key = `${dir}\0${command}`;
    groups.set(key, (groups.get(key) ?? new Set()).add(quote(argument)));
  };
  const go = new Map<string, Set<string>>();
  const python = new Map<string, Node[]>();
  for (const t of tests) {
    if (t.file.endsWith('.py')) {
      const dir = home(root, t.file, ['pyproject.toml', 'pytest.ini', 'setup.py', 'setup.cfg', 'tox.ini', 'manage.py']);
      python.set(dir, [...(python.get(dir) ?? []), t]);
    } else if (t.file.endsWith('.go')) {
      const dir = home(root, t.file, ['go.mod']);
      const folder = path.posix.relative(dir, path.posix.dirname(t.file));
      // At the top of a module there is no folder to name.
      const key = `${dir}\0go test ${folder ? `./${quote(folder)}` : '.'}`;
      go.set(key, (go.get(key) ?? new Set()).add(t.name));
    } else {
      const dir = home(root, t.file, ['package.json']);
      const command = importedRunner(root, dir, t.file) ?? runner(root, dir);
      add(dir, command, named(command, path.posix.relative(dir, t.file)));
    }
  }
  for (const [dir, list] of python) {
    const own = pythonFor(root, dir);
    const unittest = !usesPytest(root, dir) && writtenForUnittest(root, list);
    const django = unittest && fs.existsSync(path.join(root, dir, 'manage.py'));
    for (const t of list) {
      if (!unittest) { add(dir, `${own} -m pytest`, `${path.posix.relative(dir, t.file)}::${t.name.replaceAll('.', '::')}`); continue; }
      const dotted = `${path.posix.relative(dir, t.file).slice(0, -3).replaceAll('/', '.')}.${t.name}`;
      // Django has to load its settings and make a test database first.
      if (django) { add(dir, `${own} manage.py test`, dotted); continue; }
      const top = packageRoot(root, t.file);
      const from = path.posix.relative(dir, top);
      const name = `${path.posix.relative(top, t.file).slice(0, -3).replaceAll('/', '.')}.${t.name}`;
      // A test folder that is not a package can only import the files beside it when unittest starts there.
      if (from && !from.startsWith('..')) add(dir, `${own} -m unittest discover -s ${quote(from)} -p '*.py'`, `-k*${name}`);
      else add(dir, `${own} -m unittest`, dotted);
    }
  }
  return [
    ...[...groups].map(([key, args]): [string, string] => [key, [...args].join(' ')]),
    ...[...go].map(([key, names]): [string, string] => {
      // Plain "go test" never runs benchmarks, so the ones picked are asked for by name and run once.
      const bench = [...names].filter((n) => /^Benchmark([^a-z]|$)/.test(n));
      const rest = [...names].filter((n) => !bench.includes(n));
      const only = (list: string[]): string => `'^(${list.join('|')})$'`;
      return [key, `-run ${rest.length ? only(rest) : "'^$'"}${bench.length ? ` -bench ${only(bench)} -benchtime 1x` : ''}`];
    })
  ].map(([key, rest]) => { const [dir, command] = key.split('\0') as [string, string]; return inside(dir, `${command} ${rest}`); });
}
