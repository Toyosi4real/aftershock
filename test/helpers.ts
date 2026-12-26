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
