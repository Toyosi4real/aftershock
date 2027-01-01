import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Graph } from '../src/graph.ts';
import { pick, pickAll } from '../src/pick.ts';
import { createServer } from '../src/server.ts';
import type { Report } from '../src/types.ts';
import { git, names, reached, repo } from './helpers.ts';

const CLI = path.resolve(import.meta.dirname, '../src/cli.ts');
const SMALL = {
  'a.ts': "import { b } from './b.ts';\n/** Doc. */\nexport function a() { return b() + 1; }\nexport function lonely() { return 0; }\n",
  'b.ts': 'export function b() { return 1; }\nexport function old() { return 2; }\n',
  'c.ts': "import { old } from './b.ts';\nexport const c = () => old();\n",
  'a.test.ts': "import { test } from 'node:test';\nimport { a } from './a.ts';\ntest('a works', () => { a(); });\ntest('nothing', () => {});\n",
  'style.css': 'a{}', 'README.md': 'hi'
};

test('comments, layout and moved lines are not changes', async (t) => {
  const { project, write } = await repo(t, SMALL);
  await write({ 'a.ts': "\n\n// New comment\nimport { b } from './b.ts';\nexport function lonely() {\n  return 0\n}\n/** Other words. */\nexport function a() {\n  return b() + 1; // why\n}\n" });
  const r = await project.compare();
  assert.deepEqual(r.changes, []);
  assert.deepEqual(r.commands, []);
});

test('quote style, a comma after the last item and brackets around one parameter are layout, but different text is a change', async (t) => {
  const LIST = "export const greet = (name: string) => ['hello', name];\nexport const holes = [1, , ];\nexport function join(a: string, b: string) { return a + 'x' + b; }\nexport const twice = (list: number[]) => list.map(n => n * 2);\nexport const wrap = (n: number) => [n].map((m) => (m + 1) * 2);\n";
  const { project, write } = await repo(t, { 'list.ts': LIST });
  await write({ 'list.ts': 'export const greet = (name: string,) => [\n  "hello",\n  name,\n];\nexport const holes = [1, , ];\nexport function join(a: string, b: string,) { return a + "x" + b; }\nexport const twice = (list: number[]) => list.map((n) => n * 2);\nexport const wrap = (n: number) => [n].map(m => (m + 1) * 2);\n' });
  assert.deepEqual((await project.compare()).changes, []);
  await write({ 'list.ts': LIST.replace("'hello'", "'hallo'").replace('[1, , ]', '[1, ]').replace('(m + 1) * 2', 'm + 1 * 2') });
  assert.deepEqual((await project.compare()).changes.map((c) => c.node.name), ['greet', 'holes', 'wrap']);
});

test('Python: the words at the top of a file, class or function are comments', async (t) => {
  const TOOL = '"""Does things."""\nimport os\n\nclass Tool:\n    """A tool."""\n    def run(self):\n        """Runs."""\n        return os.name\n\nprint("ready")\n';
  const { project, write } = await repo(t, { 'tool.py': TOOL });
  await write({ 'tool.py': TOOL.replace('Does things.', 'Does other things.\n\nAt length.\n').replace('A tool', 'One tool').replace('Runs', 'Runs it') });
  assert.deepEqual((await project.compare()).changes, []);
  await write({ 'tool.py': TOOL.replace('ready', 'steady') });
  assert.deepEqual((await project.compare()).changes.map((c) => c.node.name), ['(file)']);
});

test('finds edits, additions and removals, with what still depends on removed code', async (t) => {
  const { project, write } = await repo(t, SMALL);
  await write({ 'b.ts': 'export function b() { return 9; }\nexport function fresh() { return 3; }\n', 'style.css': 'b{}', 'README.md': 'x' });
  const r = await project.compare();
  assert.deepEqual(r.changes.map((c) => `${c.kind} ${c.node.name}`), ['edited b', 'added fresh', 'removed old']);
  assert.deepEqual(reached(r), { b: '0', fresh: '0', old: '0', a: '1', c: '1', 'a works': '2' });
  assert.deepEqual(names(r, r.unwatched), ['fresh']);
  assert.deepEqual(r.commands, ['node --test a.test.ts']);
  assert.deepEqual(r.untraced, ['style.css']);
});

test('pointing an import somewhere else is a change, even when the function reads the same', async (t) => {
  const { project, write } = await repo(t, { ...SMALL, 'b2.ts': 'export function b() { return 5; }\n' });
  await write({ 'a.ts': SMALL['a.ts'].replace('./b.ts', './b2.ts') });
  assert.deepEqual((await project.compare()).changes.map((c) => c.node.name), ['a']);
});

test('a renamed file leaves behind the code that still uses its old name', async (t) => {
  const { root, project } = await repo(t, SMALL);
  git(root, 'mv', 'b.ts', 'moved.ts');
  const r = await project.compare();
  assert.deepEqual(r.changes.map((c) => `${c.kind} ${c.id}`).sort(), ['added moved.ts#b', 'added moved.ts#old', 'removed b.ts#(file)', 'removed b.ts#b', 'removed b.ts#old']);
  assert.equal(reached(r).a, '1');
  assert.deepEqual(r.commands, ['node --test a.test.ts']);
});

test('compares with any commit, sees new files, and never touches the working folder', async (t) => {
  const { root, project, write } = await repo(t, SMALL);
  await write({ 'a.ts': SMALL['a.ts'].replace('+ 1', '+ 2') });
  git(root, 'commit', '-qam', 'second');
  await write({ 'new.py': 'def hello():\n    pass\n' });
  const before = git(root, 'status', '--porcelain');
  assert.deepEqual((await project.compare('HEAD')).changes.map((c) => c.id), ['new.py#hello']);
  assert.deepEqual((await project.compare('HEAD~1')).changes.map((c) => c.id).sort(), ['a.ts#a', 'new.py#hello']);
  assert.equal(git(root, 'status', '--porcelain'), before);
  await assert.rejects(project.compare('--output=x'), /does not know/);
});

test('files that Git leaves out of archives are still compared', async (t) => {
  const { project, write } = await repo(t, { ...SMALL, '.gitattributes': '*.test.ts export-ignore\nb.ts export-subst\n', 'b.ts': `${SMALL['b.ts']}export const made = '$Format:%H$';\n` });
  await write({ 'a.test.ts': `${SMALL['a.test.ts']}// A comment.\n`, 'b.ts': `// Another.\n${SMALL['b.ts']}export const made = '$Format:%H$';\n` });
  assert.deepEqual((await project.compare()).changes, []);
  await write({ 'a.test.ts': SMALL['a.test.ts'].replace("test('nothing', () => {});\n", '') });
  assert.deepEqual((await project.compare()).changes.map((c) => `${c.kind} ${c.node.name}`), ['removed nothing']);
});

test('"main..." compares with where the branch left main, so newer work on main is not blamed on the branch', async (t) => {
  const { root, project, write } = await repo(t, SMALL);
  git(root, 'checkout', '-qb', 'feature');
  await write({ 'a.ts': SMALL['a.ts'].replace('return 0', 'return 7') });
  git(root, 'commit', '-qam', 'on the branch');
  git(root, 'checkout', '-q', 'main');
  await write({ 'b.ts': SMALL['b.ts'].replace('return 1', 'return 4') });
  git(root, 'commit', '-qam', 'on main');
  git(root, 'checkout', '-q', 'feature');
  assert.deepEqual((await project.compare('main')).changes.map((c) => c.node.name), ['lonely', 'b']);
  const mine = await project.compare('main...');
  assert.deepEqual([mine.title, mine.changes.map((c) => c.node.name)], ['Changes since main...', ['lonely']]);
  await assert.rejects(project.compare('nope...'), /Git does not know "nope"/);
  // The map offers the same comparison, so it has to know which branch this is.
  const server = createServer(project);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const info = await (await fetch(`http://localhost:${(server.address() as { port: number }).port}/api/info`)).json() as { branch: string; branches: string[] };
  assert.deepEqual([info.branch, [...info.branches].sort()], ['feature', ['feature', 'main']]);
  git(root, 'checkout', '-q', '--orphan', 'apart');
  git(root, 'commit', '-qm', 'apart');
  await assert.rejects(project.compare('main...'), /"main" and the code here share no history/);
});

test('works before the first commit', async (t) => {
  const { root, project } = await repo(t, SMALL);
  git(root, 'update-ref', '-d', 'HEAD');
  const r = await project.compare();
  assert.ok(r.changes.length > 5 && r.changes.every((c) => c.kind === 'added'));
});

test('every step of a route is one further than the step before it, even where a guess would be a short cut', () => {
  const node = (id: string) => ({ id, file: 'a.ts', name: id, kind: 'function' as const, start: 1, end: 1, hash: '' });
  const edge = (from: string, to: string, sure = true) => ({ from, to, line: 1, sure });
  // `far` is surely three steps away and possibly one. `user` only guesses that it uses `far`.
  const graph = new Graph({ nodes: ['change', 'one', 'two', 'far', 'user', 'last'].map(node), edges: [edge('one', 'change'), edge('two', 'one'), edge('far', 'two'), edge('far', 'change', false), edge('user', 'far', false), edge('last', 'user')] });
  assert.deepEqual(graph.impact(['change']).map((h) => `${h.id} ${h.distance} ${h.via}${h.sure ? '' : '?'}`), ['change 0 null', 'one 1 change', 'two 2 one', 'far 3 two', 'user 4 far?', 'last 5 user?']);
});

test('search puts exact names first', async (t) => {
  const { project } = await repo(t, { 'm.ts': 'export class Box { #open() { return 1; } reopen() { return this.#open(); } openAll() { return this.reopen(); } }\nexport const spare = 1;\n' });
  const graph = await project.graph();
  assert.deepEqual(graph.search('open').map((n) => n.name), ['Box.#open', 'Box.openAll', 'Box.reopen']);
  assert.deepEqual(graph.search(''), []);
});

test('a name shared by code and its test means the code, and two pieces of code are told apart by id', async (t) => {
  const { project } = await repo(t, {
    'tax.ts': 'export function tax() { return 1; }\nexport function total() { return tax(); }\n',
    'other.ts': 'export function total() { return 2; }\n',
    'tax.test.ts': "import { test } from 'node:test';\nimport { tax } from './tax.ts';\ntest('tax', () => { tax(); });\ntest('only a test', () => {});\n"
  });
  assert.equal(await pick(project, 'tax'), 'tax.ts#tax');
  assert.equal(await pick(project, 'only a test'), 'tax.test.ts#only a test');
  assert.equal(await pick(project, 'tax.test.ts#tax'), 'tax.test.ts#tax');
  await assert.rejects(pick(project, 'total'), /"total" could be 2 things\. Use one of these ids:\n {2}other\.ts#total\n {2}tax\.ts#total$/);
});

test('the command line answers, and --strict fails when changed code has no test', async (t) => {
  const { root, write } = await repo(t, SMALL);
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, '--repo', root, ...args], { encoding: 'utf8' });
  assert.match(run('what-if', 'b').stdout, /1 change, 1 other place could break, 1 of 2 tests would notice/);
  assert.match(run('what-if', 'b', 'lonely', 'a.ts#lonely').stdout, /If b, lonely changed: 2 changes, 1 other place could break/);
  const from = (cwd: string): string => spawnSync(process.execPath, [CLI, '--repo', root, 'what-if', 'b'], { encoding: 'utf8', cwd }).stdout;
  assert.match(from(root), /\nTests to run\n/);
  assert.ok(from(path.dirname(root)).includes(`\nTests to run, from ${root}\n`), 'the command only works at the top of the project');
  assert.match(run('what-if', 'b', 'nope').stderr, /Nothing is called "nope"/);
  const lost = run('what-if', 'nope');
  assert.equal(lost.status, 2);
  assert.match(lost.stderr, /Nothing is called "nope"/);
  // A mistyped command is named even where there is no repository to read.
  const typo = spawnSync(process.execPath, [CLI, '--repo', path.join(root, 'missing'), 'chek'], { encoding: 'utf8' });
  assert.equal(typo.status, 2);
  assert.match(typo.stderr, /Unknown command "chek"/);
  assert.match(run('what-if').stderr, /Say what would change/);
  assert.match(run('help').stdout, /^aftershock \[command\]/);
  assert.match(run('--version').stdout, /^\d+\.\d+\.\d+\n$/);
  const wrong = run('check', '--stict');
  assert.deepEqual([wrong.status, wrong.stderr], [2, 'Unknown option "--stict". Try --help\n']);
  assert.equal(run('check', '--base').stderr, '--base needs a value, for example: --base main\n');
  assert.equal(run('check', '--json=yes').stderr, '--json does not take a value\n');
  assert.match(run('check', 'main').stderr, /"check" does not take "main"\. To compare with a commit or branch, use --base main/);
  assert.equal(run('what-if', 'b', '--base', 'main').stderr, '--base does nothing with "what-if". It is for "check"\n');
  assert.equal(run('open', '--json').stderr, '--json does nothing with "open". It is for "check", "what-if", "fault-lines"\n');
  const where = (folder: string) => spawnSync(process.execPath, [CLI, '--repo', folder], { encoding: 'utf8' }).stderr;
  assert.match(where(path.join(root, 'missing')), /There is no folder at .*missing/);
  assert.match(where(path.dirname(root)), /is not inside a Git repository/);
  for (const port of ['http', '0', '70000', '80.5']) assert.match(run('open', '--port', port).stderr, /--port must be a number from 1 to 65535/, port);
  await write({ 'a.ts': SMALL['a.ts'].replace('return 0', 'return 7') });
  const strict = run('--strict');
  assert.equal(strict.status, 1);
  assert.match(strict.stdout, /No test reaches\n {2}lonely/);
  assert.equal(strict.stderr, '');
  // Without Python, nobody knows whether a test reaches the change, so it must not pass as tested.
  await write({ 'a.ts': SMALL['a.ts'], 'tool.py': 'def tool():\n    pass\n' });
  const bin = path.join(root, '.git', 'bin');
  await fs.mkdir(bin);
  await fs.symlink(spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim(), path.join(bin, 'git'));
  const blind = (...args: string[]) => spawnSync(process.execPath, [CLI, '--repo', root, ...args], { encoding: 'utf8', env: { ...process.env, PATH: bin } });
  assert.equal(blind('check').status, 0);
  const unread = blind('--strict');
  assert.equal(unread.status, 1, unread.stdout);
  assert.match(unread.stdout, /1 Python file was not read: Python is not installed/);
  assert.match(unread.stderr, /--strict failed: 1 changed code file could not be read, such as tool\.py/);
});

test('--json prints the whole report for scripts, from any folder of the project', async (t) => {
  const { root, write } = await repo(t, { ...SMALL, 'deep/keep.txt': '' });
  await write({ 'b.ts': SMALL['b.ts'].replace('return 1', 'return 4') });
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, '--repo', path.join(root, 'deep'), '--json', ...args], { encoding: 'utf8' });
  const report = JSON.parse(run('check').stdout) as Report;
  assert.deepEqual(report.changes.map((c) => `${c.kind} ${c.id}`), ['edited b.ts#b']);
  assert.deepEqual(report.tests, ['a.test.ts#a works']);
  assert.deepEqual(report.commands, ['node --test a.test.ts']);
  assert.deepEqual(report.hits.map((h) => [h.id, h.distance, h.via]).slice(0, 2), [['b.ts#b', 0, null], ['a.ts#a', 1, 'b.ts#b']]);
  assert.ok(report.hits.every((h) => report.nodes[h.id]), 'every hit can be looked up');
  assert.deepEqual((JSON.parse(run('what-if', 'lonely').stdout) as Report).unwatched, ['a.ts#lonely']);
  // A file stands for everything in it, typed from this folder or from the top of the project.
  for (const file of ['../b.ts', 'b.ts', path.join(root, 'b.ts')]) {
    const whole = JSON.parse(run('what-if', file).stdout) as Report;
    assert.deepEqual([whole.title, whole.changes.map((c) => c.id)], ['If b, old changed', ['b.ts#(file)', 'b.ts#b', 'b.ts#old']], file);
  }
  assert.match(run('what-if', 'missing.ts').stderr, /Nothing is called "missing\.ts"/);
  const failed = run('what-if', 'nope');
  assert.deepEqual([failed.status, failed.stdout], [2, '']);
});

test('coding agents get the same answers over MCP', async (t) => {
  const { root, write } = await repo(t, SMALL);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp', '--repo', root] }));
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    return { text: (r.content as { text: string }[])[0]!.text, failed: r.isError === true };
  };
  assert.deepEqual((await client.listTools()).tools.map((x) => x.name).sort(), ['check_changes', 'fault_lines', 'find_code', 'what_if']);
  assert.match((await call('check_changes', {})).text, /Nothing that can break has changed/);
  await write({ 'b.ts': SMALL['b.ts'].replace('return 1', 'return 4') });
  assert.match((await call('check_changes', {})).text, /edited {2}b .*\nTests to run, from .*\n {2}node --test a\.test\.ts/s);
  assert.match((await call('find_code', { query: 'lone' })).text, /a\.ts#lonely {2}line 4/);
  assert.equal((await call('what_if', { name: 'missing' })).failed, true);
  assert.match((await call('what_if', { name: 'lonely' })).text, /^If lonely changed: 1 change, 0 other places could break/);
  assert.match((await call('what_if', { name: ['b', 'lonely', 'a.ts#lonely'] })).text, /^If b, lonely changed: 2 changes, 1 other place could break/);
  assert.match((await call('what_if', { name: 'a.ts' })).text, /^If a, lonely changed: 3 changes/);
  assert.match((await call('what_if', { name: ['b', 'lonely'], limit: 1 })).text, /Changed\n.*\n {2}and 1 more\. Raise the limit to see them\n/);
  assert.deepEqual(await call('what_if', { name: ['b', 'missing'] }), { text: 'Nothing is called "missing"', failed: true });
});

test('the server only answers this computer and only shows code it has read', async (t) => {
  const { root, project } = await repo(t, SMALL);
  await fs.writeFile(path.join(root, '.env'), 'SECRET=1');
  const server = createServer(project);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const get = (url: string, host = `localhost:${port}`) => new Promise<string>((done, fail) => {
    http.get({ host: '127.0.0.1', port, path: url, headers: { host }, agent: false }, (r) => {
      let body = '';
      r.setEncoding('utf8').on('data', (d: string) => { body += d; }).on('end', () => done(`${body}\n${r.statusCode}`));
    }).on('error', fail);
  });
  assert.match(await get('/api/code?id=b.ts%23b'), /return 1.*\n200$/s);
  assert.deepEqual(JSON.parse((await get('/api/code?id=b.ts%23(file)')).slice(0, -4)), { first: 1, lines: SMALL['b.ts'].trimEnd().split('\n'), more: 0 });
  await fs.writeFile(path.join(root, 'long.ts'), `export function long() {\n${'  1;\n'.repeat(500)}}\n`);
  const long = JSON.parse((await get('/api/code?id=long.ts%23long')).slice(0, -4)) as { first: number; lines: string[]; more: number };
  assert.deepEqual([long.first, long.lines.length, long.more], [1, 400, 102]);
  assert.equal((JSON.parse((await get('/api/info')).slice(0, -4)) as { root: string }).root, root);
  assert.match(await get('/api/info', 'evil.example'), /403$/);
  for (const url of ['/api/code?id=.env', '/../../src/cli.ts', '/..%2f..%2fpackage.json', '/api/constructor']) assert.match(await get(url), /40[04]$/, url);
  assert.match(await get('/api/changes?base=nope'), /does not know \\"nope\\".*400$/s);
  assert.match(await get('/api/what-if?id=b.ts%23b&id=a.ts%23lonely'), /If b, lonely changed.*200$/s);
  assert.match(await get('/api/what-if'), /Say which code would change.*400$/s);
});

test('the server says how to build the page when it has not been built', async (t) => {
  const { root, project } = await repo(t, SMALL);
  const server = createServer(project, path.join(root, 'no-build'));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const page = await fetch(`http://localhost:${port}/`);
  assert.equal(page.status, 503);
  assert.match(await page.text(), /npm run build/);
  assert.equal((await fetch(`http://localhost:${port}/assets/missing.js`)).status, 404);
  assert.equal((await fetch(`http://localhost:${port}/api/version`)).status, 200);
});

test('an import that is only there to load a file is code, so adding one is a change', async (t) => {
  const { project, write } = await repo(t, {
    'src/setup.ts': 'globalThis.name = "x";\n',
    'src/a.ts': 'export const f = () => 1;\n',
    'test/a.test.ts': "import { test } from 'node:test';\nimport { f } from '../src/a.ts';\ntest('a', () => { f(); });\n"
  });
  await write({ 'src/a.ts': "import './setup.ts';\nexport const f = () => 1;\n" });
  const r = await project.compare();
  assert.deepEqual(r.changes.map((c) => `${c.kind} ${c.id}`), ['edited src/a.ts#(file)']);
  assert.deepEqual(names(r, r.tests), ['a']);
});

test('deleting a file breaks every test in the files that still load it', async (t) => {
  const { project, write, root } = await repo(t, {
    'setup.ts': 'globalThis.name = "x";\n', 'tool.ts': 'export const f = () => 1;\n', 'other.ts': 'export const g = () => 1;\n',
    'a.test.ts': "import { test } from 'node:test';\nimport { f } from './tool.ts';\ntest('uses it', () => { f(); });\ntest('beside it', () => {});\n",
    'b.test.ts': "import { test } from 'node:test';\nimport './setup.ts';\ntest('after setup', () => {});\n",
    'c.test.ts': "import { test } from 'node:test';\nimport { g } from './other.ts';\ntest('stops using it', () => { g(); });\ntest('not affected', () => {});\n"
  });
  for (const f of ['setup.ts', 'tool.ts', 'other.ts']) await fs.rm(path.join(root, f));
  await write({ 'c.test.ts': "import { test } from 'node:test';\ntest('stops using it', () => {});\ntest('not affected', () => {});\n" });
  const r = await project.compare();
  assert.deepEqual(r.changes.filter((c) => c.node.kind === 'file').map((c) => `${c.kind} ${c.node.file}`).sort(), ['removed setup.ts', 'removed tool.ts']);
  assert.deepEqual(names(r, r.tests), ['after setup', 'beside it', 'stops using it', 'uses it']);
});

test('Python: an import that nothing else in the file names is code, for what it loads or hands on', async (t) => {
  const { project, write } = await repo(t, {
    'plugin.py': 'print("loaded")\n', 'tool.py': 'def f():\n    return 1\n', 'shop/__init__.py': 'from .a import g\n',
    'shop/a.py': 'def g():\n    return 1\n', 'shop/b.py': 'def g():\n    return 2\n',
    'test_all.py': 'from shop import g\nfrom tool import f\n\ndef test_f():\n    f()\n\ndef test_g():\n    g()\n'
  });
  const edited = async (): Promise<string[]> => (await project.compare()).changes.map((c) => c.id);
  await write({ 'tool.py': 'import plugin\n\ndef f():\n    return 1\n' });
  assert.deepEqual(await edited(), ['tool.py#(file)']);
  await write({ 'tool.py': 'def f():\n    return 1\n', 'shop/__init__.py': 'from .b import g\n' });
  assert.deepEqual(await edited(), ['shop/__init__.py#(file)']);
});

test('a changed list of Python packages is mentioned, and plain words are not', async (t) => {
  const { project, write } = await repo(t, { 'requirements.txt': 'a==1\n', 'app/dev-requirements.txt': 'b==1\n', 'notes.txt': 'hi\n' });
  await write({ 'requirements.txt': 'a==2\n', 'app/dev-requirements.txt': 'b==2\n', 'notes.txt': 'hello\n' });
  assert.deepEqual((await project.compare()).untraced, ['app/dev-requirements.txt', 'requirements.txt']);
});

test('only files that are read are unpacked from an earlier version, so large media is never fetched', async (t) => {
  const { root, project, write } = await repo(t, { ...SMALL, 'film.mp4': 'film', '.gitattributes': '*.mp4 filter=far\n' });
  // Git LFS works like this: a filter fetches the real file when it is unpacked.
  git(root, 'config', 'filter.far.smudge', `touch "${path.join(root, 'fetched')}"; cat`);
  await write({ 'b.ts': 'export function b() { return 5; }\nexport function old() { return 2; }\n' });
  assert.deepEqual((await project.compare()).changes.map((c) => c.id), ['b.ts#b']);
  await assert.rejects(fs.access(path.join(root, 'fetched')));
});

test('run from a Git hook of one repository, it still reads the repository it is given', async (t) => {
  const [here, other] = [await repo(t, { 'a.ts': 'export const a = 1;\n' }), await repo(t, { 'b.ts': 'export const b = 1;\n' })];
  await other.write({ 'b.ts': 'export const b = 2;\n' });
  const hook = { ...process.env, GIT_DIR: path.join(here.root, '.git'), GIT_INDEX_FILE: path.join(here.root, '.git/index') };
  const out = spawnSync(process.execPath, [CLI, '--repo', other.root, '--json'], { encoding: 'utf8', env: hook });
  assert.deepEqual((JSON.parse(out.stdout) as Report).changes.map((c) => c.id), ['b.ts#b'], out.stderr);
});

test('a folder stands for everything in it, but a name in the code comes first', async (t) => {
  const { project } = await repo(t, { 'store/a.ts': 'export const a = 1;\n', 'store/deep/b.ts': 'export const b = 1;\n', 'main.ts': 'export const store = 1;\n', 'stores/c.ts': 'export const c = 1;\n' });
  const names = async (name: string, folder = ''): Promise<string[]> => (await pickAll(project, name, folder)).filter((id) => !id.endsWith('(file)'));
  for (const typed of ['store/', './store/', path.join(project.root, 'store')]) assert.deepEqual(await names(typed), ['store/a.ts#a', 'store/deep/b.ts#b'], typed);
  assert.deepEqual(await names('deep', 'store'), ['store/deep/b.ts#b']);
  assert.deepEqual(await names('store'), ['main.ts#store']);
});
