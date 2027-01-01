import type { Node, Report } from './types.ts';

export const many = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;
export const label = (n: Node): string => (n.kind === 'file' ? `${n.file} (when loaded)` : n.name);
const place = (n: Node): string => `${n.file}:${n.start}`;

/** The report as plain text, for terminals and agents. Lists stop at `limit`, and `hint` says how to see the rest. `folder` is where the commands work, when that is not where the reader is. */
export function describe(r: Report, limit = 25, hint = '', folder = ''): string {
  const out: string[] = [];
  const node = (id: string): Node => r.nodes[id]!;
  const more = (n: number): string[] => (n > limit ? [`  and ${n - limit} more${hint}`] : []);
  if (r.changes.length === 0) out.push(r.title + '.');
  else {
    const reached = r.hits.filter((h) => h.distance > 0 && node(h.id).kind !== 'test');
    out.push(`${r.title}: ${many(r.changes.length, 'change')}, ${many(reached.length, 'other place')} could break, ${r.tests.length} of ${many(r.totalTests, 'test')} would notice.`);
    out.push('', 'Changed');
    for (const c of r.changes.slice(0, limit)) out.push(`  ${c.kind.padEnd(8)}${label(c.node)}  ${place(c.node)}`);
    out.push(...more(r.changes.length));
    if (reached.length) {
      out.push('', 'Could break, nearest first');
      for (const h of reached.slice(0, limit)) out.push(`  ${String(h.distance).padEnd(3)}${label(node(h.id))}  ${place(node(h.id))}${h.via ? `  uses ${label(node(h.via))}` : ''}${h.sure ? '' : '  (possible)'}`);
      out.push(...more(reached.length));
    }
  }
  if (r.unwatched.length) out.push('', 'No test reaches', ...r.unwatched.slice(0, limit).map((id) => `  ${label(node(id))}  ${place(node(id))}`), ...more(r.unwatched.length));
  if (r.commands.length) out.push('', `Tests to run${folder && `, from ${folder}`}`, ...r.commands.map((c) => `  ${c}`));
  if (r.untraced.length) out.push('', 'Also changed, but cannot be traced. Run every test if these matter', ...r.untraced.slice(0, limit).map((f) => `  ${f}`), ...more(r.untraced.length));
  if (r.warnings.length) out.push('', ...r.warnings.map((w) => `Warning: ${w}`));
  return out.join('\n');
}
