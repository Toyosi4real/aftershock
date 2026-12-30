import type { Change, Edge, Facts, Hit, Node } from './types.ts';

/** Who uses what, ready to be walked from a change to everything that depends on it. */
export class Graph {
  readonly nodes: Map<string, Node>;
  #usedBy = new Map<string, Edge[]>();
  #uses = new Map<string, Edge[]>();
  #index: Numbered | undefined;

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

  /**
   * How much rests on one piece of code and how near a test is, which is all a ranking needs to know about it.
   * The same answer `impact` gives, counted without building the list, because a ranking asks this of every node.
   */
  reach(id: string): { places: number; tests: number; nearest: number | null; sure: boolean } {
    const index = this.#index ??= this.#number();
    const start = index.of.get(id);
    const found = { places: 0, tests: 0, nearest: null as number | null, sure: true };
    if (start === undefined) return found;
    const { users, test, seen, steps, queue } = index;
    // First by sure routes only, which are preferred, then by any route for what is left.
    for (const any of [false, true]) {
      const mark = ++index.round;
      seen[start] = mark;
      steps[start] = 0;
      queue[0] = start;
      for (let head = 0, tail = 1; head < tail; head++) {
        const at = queue[head]!;
        const edges = users[at]!;
        for (let i = 0; i < edges.length; i += 2) {
          const from = edges[i]!;
          if (seen[from] === mark || (!any && edges[i + 1] === 0)) continue;
          seen[from] = mark;
          steps[from] = steps[at]! + 1;
          queue[tail++] = from;
          if (index.sure[from] === index.pass && any) continue;
          if (!any) index.sure[from] = index.pass;
          if (test[from] === 0) { found.places++; continue; }
          found.tests++;
          // A test that only may reach it is worth less than one that does, so it stands one step further off.
          const worth = steps[from]! + (any ? 1 : 0);
          const best = found.nearest === null ? Infinity : found.nearest + (found.sure ? 0 : 1);
          if (worth < best || (worth === best && steps[from]! < found.nearest!)) { found.nearest = steps[from]!; found.sure = !any; }
        }
      }
    }
    index.pass++;
    return found;
  }

  /** Give every node a number, so that a walk can keep its notes in plain arrays. */
  #number(): Numbered {
    const ids = [...this.nodes.keys()];
    const of = new Map(ids.map((id, i) => [id, i]));
    const users = ids.map((id) => (this.#usedBy.get(id) ?? []).flatMap((e) => [of.get(e.from)!, e.sure ? 1 : 0]));
    const blank = (): Int32Array => new Int32Array(ids.length);
    return { of, users, test: Uint8Array.from(ids, (id) => (this.nodes.get(id)!.kind === 'test' ? 1 : 0)), seen: blank(), steps: blank(), queue: blank(), sure: blank(), round: 0, pass: 1 };
  }

  /** Everything at least one test leads to. */
  watched(): Set<string> {
    const seen = new Set([...this.nodes.values()].filter((n) => n.kind === 'test').map((n) => n.id));
    for (const id of seen) for (const e of this.#uses.get(id) ?? []) seen.add(e.to);
    return seen;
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

/** `users[n]` holds pairs: a node that uses n, then 1 when it surely does. The rest are notes for the walk in `reach`. */
interface Numbered { of: Map<string, number>; users: number[][]; test: Uint8Array; seen: Int32Array; steps: Int32Array; queue: Int32Array; sure: Int32Array; round: number; pass: number }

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
