import type { FaultLines, Node, Report } from '../../src/types.ts';

export interface Info { name: string; /** The top of the project, where the test commands work. */ root: string; version: string; code: number; tests: number; files: number; /** The branch that is checked out, or nothing when none is. */ branch: string; branches: string[]; commits: { id: string; title: string }[] }
export interface Code { first: number; lines: string[]; /** Lines left out because the code is long. */ more: number }
/** What the map is about: real changes since a commit, an imagined change, or the fault lines with one of them chosen. */
export type Focus = { base: string } | { ids: string[] } | { lines: string | null };

async function get<T>(path: string, query: [string, string][] = []): Promise<T> {
  const response = await fetch(`/api/${path}?${new URLSearchParams(query)}`).catch(() => { throw new Error('Aftershock is not running. Start it again with "npm start"'); });
  const body = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(body.error ?? 'Something went wrong');
  return body;
}

export const api = {
  info: () => get<Info>('info'),
  version: () => get<{ version: string }>('version'),
  report: (f: { base: string } | { ids: string[] }) => ('ids' in f ? get<Report>('what-if', f.ids.map((id) => ['id', id])) : get<Report>('changes', [['base', f.base]])),
  lines: (q = '') => get<FaultLines>('fault-lines', q ? [['q', q]] : []),
  search: (q: string) => get<Node[]>('search', [['q', q]]),
  code: (id: string) => get<Code>('code', [['id', id]])
};

export const readFocus = (): Focus => {
  const q = new URLSearchParams(location.hash.slice(1));
  if (q.has('lines')) return { lines: q.get('lines') || null };
  return q.has('id') ? { ids: q.getAll('id') } : { base: q.get('since') ?? 'HEAD' };
};
export const writeFocus = (f: Focus): string => `#${new URLSearchParams('lines' in f ? [['lines', f.lines ?? '']] : 'ids' in f ? f.ids.map((id) => ['id', id]) : f.base === 'HEAD' ? [] : [['since', f.base]])}`;

/** A base as it reads in a sentence after "since". "main..." is where this branch left main. */
export const sinceWords = (base: string): string => (base === 'HEAD' ? 'the last commit' : base.endsWith('...') ? `this branch left ${base.slice(0, -3)}` : base);
