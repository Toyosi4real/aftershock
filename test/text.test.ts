import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { describe } from '../src/text.ts';
import { repo } from './helpers.ts';

const CLI = path.resolve(import.meta.dirname, '../src/cli.ts');

test('long lists are cut short, and say how much was left out', async (t) => {
  const { project, write } = await repo(t, { 'a.ts': 'export const start = 0;\n', 'one.css': 'a{}' });
  await write({ 'a.ts': 'export const one = 1;\nexport const two = 2;\nexport const three = 3;\n', 'one.css': 'b{}', 'two.css': 'b{}', 'three.css': 'b{}' });
  const r = await project.compare();
  assert.match(describe(r), /No test reaches\n {2}one .*\n {2}two .*\n {2}three .*\n\nAlso changed.*\n {2}one\.css\n {2}three\.css\n {2}two\.css$/);
  const short = describe(r, 2);
  assert.match(short, /No test reaches\n {2}one .*\n {2}two .*\n {2}and 1 more\n/);
  assert.match(short, /Also changed.*\n {2}one\.css\n {2}three\.css\n {2}and 1 more$/);
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, '--repo', project.root, ...args], { encoding: 'utf8' });
  assert.match(run('check', '--limit', '2').stdout, /Changed\n.*\n.*\n {2}and 3 more\. Raise --limit to see them\n/);
  assert.doesNotMatch(run('check', '--limit', '5').stdout, / more/);
  assert.equal(run('check', '--limit', 'few').stderr, '--limit must be a whole number from 1 up, not "few"\n');
});

test('a what-if about many things names the first few and counts the rest', async (t) => {
  const { project } = await repo(t, { 'many.ts': [1, 2, 3, 4, 5, 6].map((n) => `export const v${n} = ${n};`).join('\n') });
  const ids = [...(await project.graph()).nodes.keys()];
  assert.equal((await project.whatIf(ids)).title, 'If v1, v2, v3 and 3 more changed');
  assert.equal((await project.whatIf(ids.slice(0, 5))).title, 'If v1, v2, v3, v4 changed');
  assert.equal((await project.whatIf(['many.ts#(file)'])).title, 'If many.ts changed');
});
