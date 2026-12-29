import type { Graph } from './graph.ts';
import { HALF_LIFE, ago, type Past } from './history.ts';
import { many } from './text.ts';
import type { Churn, FaultLine, FaultLines, Node } from './types.ts';

/** How much of the score is about what depends on the code, and how much about how often it changes. */
export const WEIGHTS = { reach: 0.6, churn: 0.4 };
/** This many recent changes count as the most churn there is. */
export const BUSY = 10;
const QUIET = new Set(['test', 'type', 'file']);
const round = (n: number): number => Math.round(n * 100) / 100;

/** How likely a mistake is to go unseen, from how near the nearest test is. A test that only may reach it counts as one step further. */
export function exposure(nearest: number | null, sure: boolean): number {
  return nearest === null ? 1 : round(Math.min(0.7, 0.25 + 0.15 * (nearest - (sure ? 1 : 0))));
}

function sentence(node: Node, places: number, nearest: number | null, sure: boolean, churn: Churn, past: Past, now: number): string {
  const parts: string[] = [];
  if (past.uncommitted.has(node.id)) parts.push('not committed yet');
  else if (past.history.available) {
    const times = (n: number): string => (n === 1 ? 'once' : `${n} times`);
    // For new code, "changed 3 times" would count the commit that wrote it.
    const young = churn.born !== null && now / 1000 - churn.born <= HALF_LIFE * 86_400;
    if (churn.born !== null && churn.changes === 1) parts.push(`written ${ago(churn.born, now)} ago and not changed since`);
    else if (young) parts.push(`written ${ago(churn.born!, now)} ago and changed ${times(churn.changes - 1)} since`);
    else if (churn.recent > 0) parts.push(`changed ${times(churn.recent)} in ${HALF_LIFE} days`);
    else if (churn.last !== null) parts.push(`last changed ${ago(churn.last, now)} ago`);
    else parts.push(past.history.shallow ? 'no change in the history that could be read' : 'not changed in 2 years');
  }
  parts.push(places === 0 ? 'nothing else depends on it' : places === 1 ? '1 place depends on it' : `${places} places depend on it`);
  parts.push(nearest === null ? 'no test reaches it' : !sure ? `a test may reach it, ${many(nearest, 'step')} away` : nearest === 1 ? 'a test uses it directly' : `the nearest test is ${many(nearest, 'step')} away`);
  return parts.join(', ');
}

/** Rank every function, method, class and constant by how dangerous it is to change, with the reasons kept apart. */
export function faultLines(name: string, graph: Graph, past: Past, warnings: string[], now = Date.now()): FaultLines {
  const none: Churn = { changes: 0, recent: 0, weighted: 0, last: null, born: null };
  const found = [...graph.nodes.values()].filter((n) => !QUIET.has(n.kind)).map((node) => {
    const hits = graph.impact([node.id]).slice(1);
    const tests = hits.filter((h) => graph.nodes.get(h.id)!.kind === 'test');
    let nearest: number | null = null;
    let sure = true;
    for (const t of tests) {
      // A test that only may reach it is worth less than one that does, so it stands one step further off.
      const steps = t.distance + (t.sure ? 0 : 1);
      if (nearest === null || steps < nearest + (sure ? 0 : 1)) { nearest = t.distance; sure = t.sure; }
    }
    return { node, places: hits.length - tests.length, tests: tests.length, nearest, sure, churn: past.churn.get(node.id) ?? none };
  });
  const most = Math.max(0, ...found.map((f) => f.places));
  const history = past.history.available;
  const lines = found.map((f): FaultLine => {
    // The parts are rounded first, so the score can be worked out again from what is shown.
    const reach = round(most === 0 ? 0 : Math.log1p(f.places) / Math.log1p(most));
    const churn = round(history ? Math.min(1, Math.log1p(f.churn.weighted) / Math.log1p(BUSY)) : 0);
    const open = exposure(f.nearest, f.sure);
    const score = Math.round(100 * (history ? WEIGHTS.reach * reach + WEIGHTS.churn * churn : reach) * open);
    return {
      id: f.node.id, node: f.node, rank: 0, score,
      reach: { places: f.places, tests: f.tests, value: reach },
      cover: { nearest: f.nearest, sure: f.sure, exposure: open },
      churn: { ...f.churn, value: churn },
      why: sentence(f.node, f.places, f.nearest, f.sure, f.churn, past, now)
    };
  }).sort((a, b) => b.score - a.score || b.reach.places - a.reach.places || b.churn.weighted - a.churn.weighted || a.id.localeCompare(b.id));
  lines.forEach((l, i) => { l.rank = i + 1; });
  return {
    name, days: HALF_LIFE, history: past.history, total: lines.length, matched: lines.length, lines, warnings,
    formula: history ? `score = (${WEIGHTS.reach * 100}% reach + ${WEIGHTS.churn * 100}% churn) × exposure` : 'score = reach × exposure'
  };
}

/** Keep the entries in these files or folders, or whose name or file holds these words, and then the first few. */
export function narrow(all: FaultLines, root: string, paths: string[], limit: number): FaultLines {
  const wanted = paths.map((p) => (p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p).replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase()).filter((p) => p !== '' && p !== '.');
  const fits = (l: FaultLine): boolean => wanted.length === 0 || wanted.some((p) => {
    const file = l.node.file.toLowerCase();
    return file === p || file.startsWith(`${p}/`) || file.endsWith(`/${p}`) || l.id.toLowerCase().includes(p);
  });
  const lines = all.lines.filter(fits);
  return { ...all, matched: lines.length, lines: lines.slice(0, limit) };
}

/** The ranking as plain text, for terminals and agents. */
export function describeLines(r: FaultLines): string {
  if (r.total === 0) return ['No functions, classes or constants were read, so there is nothing to rank.', ...r.warnings.map((w) => `Warning: ${w}`)].join('\n');
  if (r.matched === 0) return 'No code that was read matches that. Give a file, a folder or part of a name.';
  const out = [
    `Fault lines in ${r.name}: ${r.matched === r.total ? `the ${r.lines.length} most dangerous of ${many(r.total, 'piece')} of code to change` : `${r.lines.length} of the ${r.matched} that match, ranked among all ${r.total}`}.`,
    `${r.formula}, from 0 to 100. A rule of thumb for where to be careful, not a forecast of bugs.`,
    `${r.history.note}.`
  ];
  const n = (value: number): string => value.toFixed(2);
  for (const l of r.lines) {
    const c = l.churn;
    out.push('', `${String(l.rank).padStart(3)}. ${String(l.score).padStart(3)}  ${l.node.name}  ${l.node.file}:${l.node.start}`, `          ${l.why}`,
      `          reach ${n(l.reach.value)} (${many(l.reach.places, 'place')}, ${many(l.reach.tests, 'test')})${r.history.available ? `  churn ${n(c.value)} (${many(c.changes, 'change')}, ${c.recent} in ${r.days} days)` : ''}  exposure ${n(l.cover.exposure)} (${l.cover.nearest === null ? 'no test' : `${l.cover.sure ? '' : 'possible '}test ${many(l.cover.nearest, 'step')} away`})`);
  }
  if (r.matched > r.lines.length) out.push('', `and ${r.matched - r.lines.length} more. Raise the limit to see them.`);
  out.push(...(r.warnings.length ? ['', ...r.warnings.map((w) => `Warning: ${w}`)] : []));
  return out.join('\n');
}
