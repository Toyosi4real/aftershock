import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Read-only Git, with the repository's own hooks and helpers switched off. */
export async function git(root: string, ...args: string[]): Promise<string> {
  return gitWith({}, root, ...args);
}

async function gitWith(env: NodeJS.ProcessEnv, root: string, ...args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false', '--no-optional-locks', '-C', root, ...args], { maxBuffer: 1 << 28, env: { ...process.env, ...env } });
  return stdout;
}

export async function findRoot(folder: string): Promise<string> {
  const full = path.resolve(folder);
  if (!(await fs.stat(full).catch(() => undefined))?.isDirectory()) throw new Error(`There is no folder at ${full}`);
  try {
    return (await git(full, 'rev-parse', '--show-toplevel')).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('Git is not installed, and Aftershock needs it to see what changed');
    throw new Error(`${full} is not inside a Git repository`);
  }
}

/** The commit a name stands for. "main..." stands for where this branch left main, as it does for `git diff`. */
export async function commitOf(root: string, ref: string): Promise<string> {
  if (ref.endsWith('...') && ref.length > 3) {
    const other = await commitOf(root, ref.slice(0, -3));
    try {
      return (await git(root, 'merge-base', other, 'HEAD')).trim();
    } catch {
      throw new Error(`"${ref.slice(0, -3)}" and the code here share no history, so there is no point where they parted`);
    }
  }
  try {
    return (await git(root, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`)).trim();
  } catch {
    // Before the first commit there is nothing to compare with, so everything counts as new.
    if (ref === 'HEAD') return (await git(root, 'hash-object', '-t', 'tree', '/dev/null')).trim();
    throw new Error(`Git does not know "${ref}"`);
  }
}

const lines = (text: string): string[] => text.split('\0').filter(Boolean);

/** Files Git tracks or would track. */
export async function listFiles(root: string): Promise<string[]> {
  const [all, gone] = await Promise.all([git(root, 'ls-files', '-z', '-co', '--exclude-standard'), git(root, 'ls-files', '-z', '-d')]);
  const deleted = new Set(lines(gone));
  return [...new Set(lines(all))].filter((f) => !deleted.has(f)).sort();
}

export async function changedFiles(root: string, commit: string): Promise<string[]> {
  // A renamed file is listed under both names, so code that still uses the old one is found.
  const [changed, fresh] = await Promise.all([git(root, 'diff', '--name-only', '--no-renames', '--no-ext-diff', '--no-textconv', '-z', commit, '--'), git(root, 'ls-files', '-z', '-o', '--exclude-standard')]);
  return [...new Set([...lines(changed), ...lines(fresh)])].sort();
}

/** The files of an earlier version, unpacked in a temporary folder, so the working folder is never touched. */
export async function withSnapshot<T>(root: string, commit: string, use: (folder: string) => Promise<T>): Promise<T> {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aftershock-')));
  try {
    const out = path.join(folder, 'files');
    await fs.mkdir(out);
    // Not "git archive", which leaves out files marked export-ignore. Their code would then look brand new.
    const index = { GIT_INDEX_FILE: path.join(folder, 'index') };
    await gitWith(index, root, 'read-tree', commit);
    await gitWith(index, root, 'checkout-index', '--all', `--prefix=${out}${path.sep}`);
    return await use(out);
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
}
