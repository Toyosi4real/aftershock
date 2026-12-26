import type { Node, Report } from '../../src/types.ts';

export interface Info { name: string; version: string; code: number; tests: number; files: number; branches: string[]; commits: { id: string; title: string }[] }
export interface Fault { node: Node; reach: number; tests: number }
export interface Code { first: number; lines: string[] }
/** What the map is about: real changes since a commit, or an imagined change. */
export type Focus = { base: string } | { ids: string[] };

async function get<T>(path: string, query: [string, string][] = []): Promise<T> {
  const response = await fetch(`/api/${path}?${new URLSearchParams(query)}`).catch(() => { throw new Error('Aftershock is not running. Start it again with "npm start"'); });
  const body = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(body.error ?? 'Something went wrong');
  return body;
}

export const api = {
  info: () => get<Info>('info'),
  version: () => get<{ version: string }>('version'),
  report: (f: Focus) => ('ids' in f ? get<Report>('what-if', f.ids.map((id) => ['id', id])) : get<Report>('changes', [['base', f.base]])),
  faults: () => get<Fault[]>('faults'),
  search: (q: string) => get<Node[]>('search', [['q', q]]),
  code: (id: string) => get<Code>('code', [['id', id]])
};

export const readFocus = (): Focus => {
  const q = new URLSearchParams(location.hash.slice(1));
  return q.has('id') ? { ids: q.getAll('id') } : { base: q.get('since') ?? 'HEAD' };
};
export const writeFocus = (f: Focus): string => `#${new URLSearchParams('ids' in f ? f.ids.map((id) => ['id', id]) : f.base === 'HEAD' ? [] : [['since', f.base]])}`;
