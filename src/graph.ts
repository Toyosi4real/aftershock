import type { Change, Edge, Facts, Hit, Node } from './types.ts';

/** Who uses what, ready to be walked from a change to everything that depends on it. */
export class Graph {
  readonly nodes: Map<string, Node>;
  #usedBy = new Map<string, Edge[]>();
  #uses = new Map<string, Edge[]>();

  constructor(facts: Pick<Facts, 'nodes' | 'edges'>) {
    this.nodes = new Map(facts.nodes.map((n) => [n.id, n]));
    for (const e of facts.edges) {
      if (!this.nodes.has(e.from) || !this.nodes.has(e.to)) continue;
      push(this.#usedBy, e.to, e);
      push(this.#uses, e.from, e);
    }
  }

  /** Everything a change could reach, nearest first. Sure routes are preferred, even when a guess would be shorter. */
  impact(changed: string[]): Hit[] {
    const sure = this.#spread(changed, true);
    const all = this.#spread(changed, false);
    return [...all.values()].map((h) => sure.get(h.id) ?? h).sort((a, b) => a.distance - b.distance || a.id.localeCompare(b.id));
  }

  #spread(changed: string[], sure: boolean): Map<string, Hit> {
    const found = new Map<string, Hit>(changed.filter((id) => this.nodes.has(id)).map((id) => [id, { id, distance: 0, via: null, line: 0, sure }]));
    const queue = [...found.values()];
    for (const at of queue) {
      for (const e of this.#usedBy.get(at.id) ?? []) {
        if (found.has(e.from) || (sure && !e.sure)) continue;
        const hit = { id: e.from, distance: at.distance + 1, via: at.id, line: e.line, sure };
        found.set(hit.id, hit);
        queue.push(hit);
      }
    }
    return found;
  }

  /** Everything at least one test leads to. */
  watched(): Set<string> {
    const seen = new Set([...this.nodes.values()].filter((n) => n.kind === 'test').map((n) => n.id));
    for (const id of seen) for (const e of this.#uses.get(id) ?? []) seen.add(e.to);
    return seen;
  }

  /** The code that most other code rests on: where a mistake would travel furthest. */
  faults(limit: number): { node: Node; reach: number; tests: number }[] {
    const quiet = new Set(['test', 'type', 'file']);
    const direct = [...this.nodes.values()].filter((n) => !quiet.has(n.kind)).map((node) => ({ node, users: this.#usedBy.get(node.id)?.length ?? 0 }))
      .filter((x) => x.users > 0).sort((a, b) => b.users - a.users || a.node.id.localeCompare(b.node.id)).slice(0, 80);
    return direct.map(({ node }) => {
      const kinds = this.impact([node.id]).slice(1).map((h) => this.nodes.get(h.id)!.kind);
      const tests = kinds.filter((k) => k === 'test').length;
      return { node, reach: kinds.length - tests, tests };
    }).sort((a, b) => b.reach - a.reach || b.tests - a.tests).slice(0, limit);
  }

  search(query: string, limit = 20): Node[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const score = (n: Node): number => {
      const name = n.name.toLowerCase();
      const last = name.slice(name.lastIndexOf('.') + 1).replace(/^#/, '');
      if (n.id.toLowerCase() === q) return 0;
      if (name === q) return 1;
      if (last === q) return 2;
      if (name.startsWith(q) || last.startsWith(q)) return 3;
      if (name.includes(q)) return 4;
      return n.id.toLowerCase().includes(q) ? 5 : 9;
    };
    return [...this.nodes.values()].filter((n) => n.kind !== 'file').map((n) => ({ n, s: score(n) + (n.kind === 'test' ? 0.5 : 0) })).filter((x) => x.s < 9)
      .sort((a, b) => a.s - b.s || a.n.name.length - b.n.name.length || a.n.id.localeCompare(b.n.id)).slice(0, limit).map((x) => x.n);
  }
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value); else map.set(key, [value]);
}

/** Compare two versions by what each piece of code says, so comments, layout and moved lines do not count. */
export function changesBetween(before: Facts, after: Facts): Change[] {
  const old = new Map(before.nodes.map((n) => [n.id, n]));
  const now = new Set(after.nodes.map((n) => n.id));
  const changes: Change[] = [];
  for (const node of after.nodes) {
    const was = old.get(node.id);
    if (!was) { if (node.kind !== 'file') changes.push({ id: node.id, kind: 'added', node }); }
    else if (was.hash !== node.hash) changes.push({ id: node.id, kind: 'edited', node });
  }
  for (const node of before.nodes) if (!now.has(node.id) && node.kind !== 'file') changes.push({ id: node.id, kind: 'removed', node });
  return changes;
}
