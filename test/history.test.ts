import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ago, readHistory, readPatch } from '../src/history.ts';
import { Project } from '../src/project.ts';
import { CORE, DAY, NOW, aged, commit, git, repo } from './helpers.ts';

const churnOf = async (project: Project): Promise<Record<string, string>> => {
  const { churn, uncommitted } = await readHistory(project.root, (await project.facts()).nodes, NOW);
  const said = Object.fromEntries([...churn].map(([id, c]) => [id.slice(id.indexOf('#') + 1), `${c.changes} changes, ${c.recent} recent${c.born === null ? '' : ', born'}`]));
  for (const id of uncommitted) said[id.slice(id.indexOf('#') + 1)] = 'uncommitted';
  return said;
};


test('a diff is read into the lines each file lost and gained', () => {
  const sections = readPatch([
    'diff --git a/old name.ts b/new name.ts', 'similarity index 80%', 'rename from old name.ts', 'rename to new name.ts', '--- a/old name.ts\t', '+++ b/new name.ts\t',
    '@@ -3 +3,2 @@ export function a() {', '--- a/trap.ts', '+++ b/trap.ts', '+@@ -1 +1 @@', '@@ -9,0 +11 @@', '+x', '\\ No newline at end of file',
    'diff --git a/gone.ts b/gone.ts', 'deleted file mode 100644', '--- a/gone.ts', '+++ /dev/null', '@@ -1,2 +0,0 @@', '-a', '-b',
    'diff --git a/fresh.py b/fresh.py', 'new file mode 100644', '--- /dev/null', '+++ b/fresh.py', '@@ -0,0 +1 @@', '+pass'
  ].join('\n'));
  assert.deepEqual(sections, [
    { from: 'old name.ts', to: 'new name.ts', hunks: [{ was: 3, gone: 1, now: 3, came: 2 }, { was: 9, gone: 0, now: 11, came: 1 }] },
    { from: 'gone.ts', to: null, hunks: [{ was: 1, gone: 2, now: 0, came: 0 }] },
    { from: null, to: 'fresh.py', hunks: [{ was: 0, gone: 0, now: 1, came: 1 }] }
  ]);
});

test('a change counts for the function whose lines it touched, through moved lines and a renamed file', async (t) => {
  const { root, project, write } = await aged(t, 400, { 'm.ts': CORE });
  await write({ 'm.ts': CORE.replace('return 2', 'return 22') });
  commit(root, 100, 'two');
  // New lines above push everything down, in the same commit that edits one function.
  await write({ 'm.ts': `// A note.\n// Another.\n\n${CORE.replace('return 2', 'return 22').replace('return 1', 'return 11')}` });
  commit(root, 30, 'one, and a note');
  await fs.mkdir(path.join(root, 'lib'));
  git(root, 'mv', 'm.ts', 'lib/core.ts');
  await write({ 'lib/core.ts': (await fs.readFile(path.join(root, 'lib/core.ts'), 'utf8')).replace('return one()', 'return one() + 1') });
  commit(root, 10, 'move, and open');
  await write({ 'lib/core.ts': (await fs.readFile(path.join(root, 'lib/core.ts'), 'utf8')).replace('return 22', 'return 222') });
  commit(root, 2, 'two again');
  assert.deepEqual(await churnOf(project), {
    one: '2 changes, 1 recent, born', two: '3 changes, 1 recent, born', Box: '1 changes, 0 recent, born',
    'Box.open': '2 changes, 1 recent, born', 'Box.close': '1 changes, 0 recent, born'
  });

  // Edits that are not committed move the lines again, and are not history themselves.
  const before = git(root, 'status', '--porcelain');
  await write({
    'lib/core.ts': `export function fresh() {\n  return 0;\n}\n\n${(await fs.readFile(path.join(root, 'lib/core.ts'), 'utf8')).replace('return 11', 'return 111')}`,
    'lib/new.ts': 'export function untracked() { return 1; }\n'
  });
  const later = await churnOf(project);
  assert.deepEqual([later.one, later.two, later['Box.open'], later.fresh, later.untracked], ['2 changes, 1 recent, born', '3 changes, 1 recent, born', '2 changes, 1 recent, born', 'uncommitted', 'uncommitted']);
  assert.equal(git(root, 'status', '--porcelain').replace(/\?\? lib\/new\.ts\n| M lib\/core\.ts\n/g, ''), before);
});

test('a merged branch is one change, however many commits it had', async (t) => {
  const { root, project, write } = await aged(t, 50, { 'm.ts': CORE });
  git(root, 'checkout', '-qb', 'side');
  for (const [i, n] of [5, 6, 7].entries()) { await write({ 'm.ts': CORE.replace('return 2', `return ${n}`) }); commit(root, 40 - i, `side ${n}`); }
  git(root, 'checkout', '-q', 'main');
  await write({ 'm.ts': CORE.replace('return 1', 'return 10') });
  commit(root, 20, 'main');
  const date = new Date(NOW - 5 * DAY).toISOString();
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', root, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side'], { env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  const said = await churnOf(project);
  assert.deepEqual([said.one, said.two], ['2 changes, 2 recent, born', '2 changes, 2 recent, born']);
});

test('a shallow clone is read as far as it goes, and says so', async (t) => {
  const { root, write } = await aged(t, 300, { 'm.ts': CORE });
  for (const [i, n] of [5, 6, 7].entries()) { await write({ 'm.ts': CORE.replace('return 2', `return ${n}`) }); commit(root, 30 - i * 10, `edit ${n}`); }
  const copy = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aftershock-shallow-')));
  t.after(() => fs.rm(copy, { recursive: true, force: true }));
  execFileSync('git', ['clone', '-q', '--depth', '2', `file://${root}`, copy]);
  const { history, churn } = await readHistory(copy, (await new Project(copy).facts()).nodes, NOW);
  assert.deepEqual([history.available, history.shallow, history.commits], [true, true, 1]);
  assert.match(history.note, /shallow clone, so only 1 commit .* churn is undercounted/);
  // The commit where the clone stops did not write the code, so nothing is born there.
  assert.deepEqual([...churn].map(([id, c]) => [id, c.changes, c.born]), [['m.ts#two', 1, null]]);
});

test('a folder without Git, or without a commit, has no history and says why', async (t) => {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aftershock-plain-')));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const plain = await readHistory(folder, [], NOW);
  assert.deepEqual([plain.history.available, plain.churn.size], [false, 0]);
  assert.match(plain.history.note, /no Git history here/);
  const { root, project } = await repo(t, { 'm.ts': CORE });
  git(root, 'update-ref', '-d', 'HEAD');
  assert.match((await readHistory(root, (await project.facts()).nodes, NOW)).history.note, /Nothing is committed yet/);
});

test('a length of time is said in the largest unit that fits', () => {
  assert.deepEqual([3600, 86_400, 45 * 86_400, 214 * 86_400, 800 * 86_400].map((s) => ago(NOW / 1000 - s, NOW)), ['less than a day', '1 day', '45 days', '7 months', '2 years']);
});

test('a setting that joins nearby blocks of a diff does not blame the code between them', async (t) => {
  const code = (n: number): string => `export function a() { return ${n}; }\n\nexport function still() { return 1; }\n\nexport function b() { return ${n}; }\n`;
  const { root, project, write } = await repo(t, { 'a.ts': code(1) });
  await write({ 'a.ts': code(2) });
  git(root, 'commit', '-qam', 'both');
  git(root, 'config', 'diff.interHunkContext', '9');
  const { churn } = await readHistory(root, (await project.facts()).nodes);
  assert.deepEqual(['a', 'still', 'b'].map((n) => churn.get(`a.ts#${n}`)?.changes), [2, 1, 2]);
});
