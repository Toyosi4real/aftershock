import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describe } from '../src/text.ts';
import { repo } from './helpers.ts';

test('long lists are cut short, and say how much was left out', async (t) => {
  const { project, write } = await repo(t, { 'a.ts': 'export const start = 0;\n', 'one.css': 'a{}' });
  await write({ 'a.ts': 'export const one = 1;\nexport const two = 2;\nexport const three = 3;\n', 'one.css': 'b{}', 'two.css': 'b{}', 'three.css': 'b{}' });
  const r = await project.compare();
  assert.match(describe(r), /No test reaches\n {2}one .*\n {2}two .*\n {2}three .*\n\nAlso changed.*\n {2}one\.css\n {2}three\.css\n {2}two\.css$/);
  const short = describe(r, 2);
  assert.match(short, /No test reaches\n {2}one .*\n {2}two .*\n {2}and 1 more\n/);
  assert.match(short, /Also changed.*\n {2}one\.css\n {2}three\.css\n {2}and 1 more$/);
});
