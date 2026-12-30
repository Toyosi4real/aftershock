import fs from 'node:fs';
import path from 'node:path';
import type { Node } from './types.ts';

const quote = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

/** The nearest folder at or above a file that holds one of these files. */
function home(root: string, file: string, markers: string[]): string {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    if (markers.some((m) => fs.existsSync(path.join(root, dir, m)))) return dir;
    if (dir === '.') return '.';
  }
}

/** The test runner a package names, or the one its workspace names further up, where shared tools are usually installed. */
function runner(root: string, dir: string): string {
  for (let at = dir; ; at = path.dirname(at)) {
    try {
      const text = fs.readFileSync(path.join(root, at, 'package.json'), 'utf8');
      if (/"vitest"/.test(text)) return 'npx vitest run';
      if (/"jest"/.test(text)) return 'npx jest';
    } catch { /* no package.json */ }
    if (at === '.') return 'node --test';
  }
}

/** Commands that run only these tests. JavaScript tests run by file, the others by name. */
export function commandsFor(root: string, tests: Node[]): string[] {
  // Brackets keep the change of folder to one line, so several lines can be pasted together.
  const inside = (dir: string, command: string): string => (dir === '.' ? command : `(cd ${quote(dir)} && ${command})`);
  const groups = new Map<string, Set<string>>();
  const add = (dir: string, command: string, argument: string): void => {
    const key = `${dir}\0${command}`;
    groups.set(key, (groups.get(key) ?? new Set()).add(argument));
  };
  const go = new Map<string, Set<string>>();
  for (const t of tests) {
    if (t.file.endsWith('.py')) {
      const dir = home(root, t.file, ['pyproject.toml', 'pytest.ini', 'setup.py', 'setup.cfg', 'tox.ini']);
      const own = ['.venv/bin/python', 'venv/bin/python'].find((f) => fs.existsSync(path.join(root, dir, f)));
      add(dir, `${own ?? 'python3'} -m pytest`, `${path.posix.relative(dir, t.file)}::${t.name.replaceAll('.', '::')}`);
    } else if (t.file.endsWith('.go')) {
      const dir = home(root, t.file, ['go.mod']);
      const folder = path.posix.relative(dir, path.posix.dirname(t.file));
      // At the top of a module there is no folder to name.
      const key = `${dir}\0go test ${folder ? `./${quote(folder)}` : '.'}`;
      go.set(key, (go.get(key) ?? new Set()).add(t.name));
    } else {
      const dir = home(root, t.file, ['package.json']);
      add(dir, runner(root, dir), path.posix.relative(dir, t.file));
    }
  }
  return [
    ...[...groups].map(([key, args]): [string, string] => [key, [...args].map(quote).join(' ')]),
    ...[...go].map(([key, names]): [string, string] => {
      // Plain "go test" never runs benchmarks, so the ones picked are asked for by name and run once.
      const bench = [...names].filter((n) => /^Benchmark([^a-z]|$)/.test(n));
      const rest = [...names].filter((n) => !bench.includes(n));
      const only = (list: string[]): string => `'^(${list.join('|')})$'`;
      return [key, `-run ${rest.length ? only(rest) : "'^$'"}${bench.length ? ` -bench ${only(bench)} -benchtime 1x` : ''}`];
    })
  ].map(([key, rest]) => { const [dir, command] = key.split('\0') as [string, string]; return inside(dir, `${command} ${rest}`); });
}
