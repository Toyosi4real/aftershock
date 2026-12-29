import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { Project } from '../src/project.ts';
import type { Report } from '../src/types.ts';

export const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-C', cwd, ...args], { encoding: 'utf8' });

export type Files = Record<string, string>;

/** A small repository with everything committed. */
export async function repo(t: TestContext, files: Files): Promise<{ root: string; project: Project; write(files: Files): Promise<void> }> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aftershock-test-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const write = async (all: Files): Promise<void> => {
    for (const [name, text] of Object.entries(all)) {
      await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await fs.writeFile(path.join(root, name), text);
    }
  };
  await write(files);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'start');
  return { root, project: new Project(root), write };
}

/** Names reached, with their distance, leaving out files. A question mark means only possible. */
export const reached = (r: Report): Record<string, string> => Object.fromEntries(r.hits.filter((h) => r.nodes[h.id]!.kind !== 'file').map((h) => [r.nodes[h.id]!.name, `${h.distance}${h.sure ? '' : '?'}`]));
export const names = (r: Report, ids: string[]): string[] => ids.map((id) => r.nodes[id]!.name).sort();

export const NOW = Date.now();
export const DAY = 86_400_000;

/** Commit everything as if it were this many days ago. */
export function commit(root: string, daysAgo: number, message: string, ...more: string[]): void {
  const date = new Date(NOW - daysAgo * DAY).toISOString();
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-C', root, 'commit', '-qam', message, ...more], { env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
}

/** A repository whose first commit is this old. */
export async function aged(t: TestContext, daysAgo: number, files: Files): Promise<Awaited<ReturnType<typeof repo>>> {
  const made = await repo(t, files);
  commit(made.root, daysAgo, 'start', '--amend');
  return made;
}


/** Two functions and a class with two methods. */
export const CORE = [
  'export function one() {', '  return 1;', '}', '',
  'export function two() {', '  return 2;', '}', '',
  'export class Box {', '  open() {', '    return one();', '  }', '  close() {', '    return two();', '  }', '}', ''
].join('\n');
