import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { describeLines, exposure, narrow } from '../src/faultlines.ts';
import { Graph } from '../src/graph.ts';
import { Project } from '../src/project.ts';
import { createServer } from '../src/server.ts';
import type { FaultLines, Node } from '../src/types.ts';
import { CORE, aged, commit, git, repo, type Files } from './helpers.ts';

const CLI = path.resolve(import.meta.dirname, '../src/cli.ts');

test('without history the score is reach and exposure alone', async (t) => {
  const { root, project } = await repo(t, { 'a.ts': 'export function a() { return 1; }\nexport function b() { return a(); }\n' });
  git(root, 'update-ref', '-d', 'HEAD');
  const lines = await project.faultLines();
  assert.match(lines.history.note, /Nothing is committed yet/);
  assert.equal(lines.formula, 'score = reach × exposure');
  assert.deepEqual(lines.lines.map((l) => [l.node.name, l.score, l.why]), [['a', 100, '1 place depends on it, no test reaches it'], ['b', 0, 'nothing else depends on it, no test reaches it']]);
  assert.doesNotMatch(describeLines(lines), /churn \d/);
});

const SHOP: Files = {
  'src/price.ts': 'export function round(n: number) { return Math.round(n); }\nexport function tax(n: number) { return round(n * 1.2); }\nexport function unused() { return 0; }\n',
  'src/cart.ts': "import { tax } from './price.ts';\nexport function total(items: number[]) { return tax(items.reduce((a, b) => a + b, 0)); }\nexport function label(items: number[]) { return `Total ${total(items)}`; }\n",
  'src/hub.ts': 'export function hub() { return 1; }\nexport function u1() { return hub(); }\nexport function u2() { return u1(); }\nexport function u3() { return u2(); }\n',
  'test/price.test.ts': "import { test } from 'node:test';\nimport { tax } from '../src/price.ts';\ntest('tax', () => { tax(1); });\n"
};

test('the ranking shows its three parts, and each entry explains itself', async (t) => {
  const { root, project, write } = await aged(t, 300, SHOP);
  for (const days of [60, 20, 3]) { await write({ 'src/hub.ts': SHOP['src/hub.ts']!.replace('return 1', `return ${days}`) }); commit(root, days, `hub ${days}`); }
  const all = await project.faultLines();
  assert.equal(all.formula, 'score = (60% reach + 40% churn) × exposure');
  assert.equal(all.total, 9);
  assert.match(all.history.note, /^Churn is read from 4 commits over 10 months$/);
  const byName = Object.fromEntries(all.lines.map((l) => [l.node.name, l]));
  const hub = byName.hub!;
  // Changed often, used by the most code, and no test anywhere near: the top of the list.
  assert.equal(all.lines[0], hub);
  assert.deepEqual([hub.rank, hub.reach, hub.cover], [1, { places: 3, tests: 0, value: 1 }, { nearest: null, sure: true, exposure: 1 }]);
  assert.deepEqual([hub.churn.changes, hub.churn.recent, hub.churn.born !== null], [4, 3, true]);
  assert.equal(hub.why, 'changed 3 times in 90 days, 3 places depend on it, no test reaches it');
  assert.equal(hub.score, Math.round(100 * (0.6 * hub.reach.value + 0.4 * hub.churn.value)));
  assert.ok(hub.churn.value > 0.5 && hub.churn.value < 1);
  // With a test right on it, the same code is a quarter as exposed.
  const [round, tax] = [byName.round!, byName.tax!];
  assert.deepEqual([tax.cover, round.cover], [{ nearest: 1, sure: true, exposure: 0.25 }, { nearest: 2, sure: true, exposure: 0.4 }]);
  assert.equal(round.why, 'written 10 months ago and not changed since, 3 places depend on it, the nearest test is 2 steps away');
  assert.equal(tax.why, 'written 10 months ago and not changed since, 2 places depend on it, a test uses it directly');
  assert.ok(hub.score > round.score && round.score > tax.score);
  assert.equal(byName.unused!.why, 'written 10 months ago and not changed since, nothing else depends on it, no test reaches it');
  assert.deepEqual(all.lines.map((l) => l.rank), all.lines.map((_, i) => i + 1));
  assert.ok(all.lines.every((l, i) => i === 0 || l.score <= all.lines[i - 1]!.score));

  // A filter keeps each entry's place in the whole project.
  const cart = narrow(all, root, [`${root}/src/cart.ts`], 1);
  assert.deepEqual([cart.matched, cart.lines.length, cart.total], [2, 1, 9]);
  assert.equal(narrow(all, root, ['./src/'], 50).matched, 9);
  assert.equal(narrow(all, root, ['nowhere'], 50).matched, 0);
  const text = describeLines(narrow(all, root, [], 2));
  assert.match(text, /^Fault lines in .*: the 2 most dangerous of 9 pieces of code to change\.\nscore = \(60% reach \+ 40% churn\) × exposure, from 0 to 100\. A rule of thumb/);
  assert.match(text, / {2}1\. +\d+ {2}hub {2}src\/hub\.ts:1\n +changed 3 times in 90 days, 3 places depend on it, no test reaches it\n +reach 1\.00 \(3 places, 0 tests\) {2}churn 0\.\d\d \(4 changes, 3 in 90 days\) {2}exposure 1\.00 \(no test\)/);
  assert.match(text, /and 7 more\. Raise the limit to see them\.$/);
});

test('new code is not said to have changed when it was only written, and a shallow clone admits what it cannot see', async (t) => {
  const { root, project, write } = await aged(t, 12, { 'm.ts': CORE });
  await write({ 'm.ts': CORE.replace('return 2', 'return 5') });
  commit(root, 4, 'two');
  const why = Object.fromEntries((await project.faultLines()).lines.map((l) => [l.node.name, l.why]));
  assert.match(why.two!, /^written 12 days ago and changed once since, /);
  assert.match(why.one!, /^written 12 days ago and not changed since, /);
  await write({ 'm.ts': `${CORE}export function later() { return 1; }\n` });
  assert.match((await project.faultLines()).lines.find((l) => l.node.name === 'later')!.why, /^not committed yet, /);

  const copy = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aftershock-shallow-')));
  t.after(() => fs.rm(copy, { recursive: true, force: true }));
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${root}`, copy]);
  const shallow = await new Project(copy).faultLines();
  assert.match(shallow.history.note, /shallow clone/);
  assert.match(shallow.lines[0]!.why, /^no change in the history that could be read, /);
});

test('a test that only may reach the code counts as one step further away', () => {
  assert.deepEqual([exposure(null, true), exposure(1, true), exposure(2, true), exposure(3, true), exposure(4, true), exposure(9, true), exposure(1, false), exposure(3, false)], [1, 0.25, 0.4, 0.55, 0.7, 0.7, 0.4, 0.7]);
});

test('the quick count behind the ranking agrees with the full walk, on graphs of every shape', () => {
  let seed = 7;
  const random = (below: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % below; };
  for (let round = 0; round < 200; round++) {
    const size = 2 + random(14);
    const nodes = Array.from({ length: size }, (_, i): Node => ({ id: `n${i}`, file: 'f.ts', name: `n${i}`, kind: random(4) === 0 ? 'test' : 'function', start: 1, end: 1, hash: '' }));
    const edges = Array.from({ length: random(size * 3) }, () => ({ from: `n${random(size)}`, to: `n${random(size)}`, line: 1, sure: random(3) > 0 })).filter((e) => e.from !== e.to);
    const graph = new Graph({ nodes, edges });
    for (const node of nodes) {
      const tests = graph.impact([node.id]).slice(1).filter((h) => graph.nodes.get(h.id)!.kind === 'test');
      const places = graph.impact([node.id]).length - 1 - tests.length;
      // The nearest test, where one that only may be reached stands a step further off and the shorter route wins a tie.
      const [best] = tests.map((t) => ({ nearest: t.distance, sure: t.sure })).sort((a, b) => a.nearest + (a.sure ? 0 : 1) - (b.nearest + (b.sure ? 0 : 1)) || a.nearest - b.nearest);
      assert.deepEqual(graph.reach(node.id), { places, tests: tests.length, nearest: best?.nearest ?? null, sure: best?.sure ?? true }, `round ${round}, ${node.id}`);
    }
  }
  assert.deepEqual(new Graph({ nodes: [], edges: [] }).reach('gone'), { places: 0, tests: 0, nearest: null, sure: true });
});

test('the command line lists fault lines as text and as JSON, for a file or the whole project', async (t) => {
  const { root } = await aged(t, 300, SHOP);
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, '--repo', root, 'fault-lines', ...args], { encoding: 'utf8' });
  assert.match(run().stdout, /^Fault lines in .*: the 9 most dangerous of 9 pieces of code to change\./);
  const one = run('src/cart.ts', '--limit', '5');
  assert.match(one.stdout, /2 of the 2 that match, ranked among all 9/);
  assert.match(one.stdout, /total {2}src\/cart\.ts:2/);
  assert.doesNotMatch(one.stdout, /hub/);
  const json = JSON.parse(run('--json', '--limit', '3').stdout) as FaultLines;
  assert.deepEqual([json.lines.length, json.matched, json.total, json.history.available], [3, 9, 9, true]);
  assert.deepEqual(Object.keys(json.lines[0]!).sort(), ['churn', 'cover', 'id', 'node', 'rank', 'reach', 'score', 'why']);
  // From inside a folder, a path may be typed as it looks from there.
  const inside = spawnSync(process.execPath, [CLI, '--repo', path.join(root, 'src'), 'fault-lines', 'price.ts', '--json'], { encoding: 'utf8' });
  assert.deepEqual((JSON.parse(inside.stdout) as FaultLines).lines.map((l) => l.node.file), ['src/price.ts', 'src/price.ts', 'src/price.ts']);
  const lost = run('docs/');
  assert.deepEqual([lost.status, lost.stdout], [2, '']);
  assert.match(lost.stderr, /No code was read from "docs\/"/);
  assert.match(run('--limit', 'many').stderr, /--limit must be a whole number from 1 up/);
});

test('an agent can ask what to be careful around in a file, and the map can ask for the list', async (t) => {
  const { root, project } = await aged(t, 300, SHOP);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp', '--repo', root] }));
  t.after(() => client.close());
  const call = async (args: Record<string, unknown>) => {
    const r = await client.callTool({ name: 'fault_lines', arguments: args });
    return { text: (r.content as { text: string }[])[0]!.text, failed: r.isError === true };
  };
  const file = await call({ path: 'src/price.ts' });
  assert.equal(file.failed, false);
  assert.match(file.text, /3 of the 3 that match.*round {2}src\/price\.ts:1\n.*3 places depend on it, the nearest test is 2 steps away/s);
  assert.match((await call({ limit: 1 })).text, /the 1 most dangerous of 9 pieces.*and 8 more/s);
  assert.match((await call({ path: 'nothing/here' })).text, /No code that was read matches that/);

  const server = createServer(project);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const get = async (query: string) => await (await fetch(`http://localhost:${port}/api/fault-lines${query}`)).json() as FaultLines;
  assert.deepEqual([(await get('')).lines.length, (await get('?limit=2')).lines.length], [9, 2]);
  assert.deepEqual((await get('?q=cart')).lines.map((l) => l.node.name).sort(), ['label', 'total']);
});
