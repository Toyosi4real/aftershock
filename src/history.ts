import { git } from './git.ts';
import type { Churn, History, Node } from './types.ts';

/** A change from this many days ago counts half as much as one from today. */
export const HALF_LIFE = 90;
/** Older history adds almost nothing to the score, so it is not read. */
const YEARS = 2;
const MOST = 4000;
const DAY = 86_400;
const CODE = ['*.ts', '*.tsx', '*.mts', '*.cts', '*.js', '*.jsx', '*.mjs', '*.cjs', '*.py', '*.go'];

/** One block of a diff: `gone` lines from `was` on the old side became `came` lines from `now` on the new side. */
interface Hunk { was: number; gone: number; now: number; came: number }
interface Section { from: string | null; to: string | null; hunks: Hunk[] }
interface Commit { time: number; root: boolean; sections: Section[] }
/** What Git remembers about each piece of code, and the code it has never seen. */
export interface Past { history: History; churn: Map<string, Churn>; uncommitted: Set<string> }
interface Tracked { id: string; start: number; end: number; inside: Tracked[]; alive: boolean }

/** Read `git log -p -U0`, or a plain diff, into the lines each file gained and lost. */
export function readPatch(text: string): Section[] {
  const sections: Section[] = [];
  const lines = text.split('\n');
  let at: Section | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith('diff --git ')) { at = { from: null, to: null, hunks: [] }; sections.push(at); continue; }
    if (!at) continue;
    const name = (prefix: string): string | null => (line.startsWith('/dev/null', 4) ? null : line.startsWith(prefix, 4) ? line.slice(6).replace(/\t$/, '') : null);
    if (line.startsWith('rename from ')) at.from = line.slice(12);
    else if (line.startsWith('rename to ')) at.to = line.slice(10);
    else if (line.startsWith('--- ')) at.from = name('a/');
    else if (line.startsWith('+++ ')) at.to = name('b/');
    else {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m) continue;
      const hunk = { was: Number(m[1]), gone: Number(m[2] ?? 1), now: Number(m[3]), came: Number(m[4] ?? 1) };
      at.hunks.push(hunk);
      // Skip the changed lines themselves, which may look like anything, even like a header.
      for (let left = hunk.gone + hunk.came; left > 0 && i + 1 < lines.length; ) { if (!lines[++i]!.startsWith('\\')) left--; }
    }
  }
  return sections;
}

/** Whether a block touches lines of this code that belong to nothing nested inside it. */
function touches(t: Tracked, h: Hunk): boolean {
  if (h.came === 0) return t.start <= h.now && h.now < t.end && !t.inside.some((c) => c.alive && c.start <= h.now && h.now < c.end);
  const first = Math.max(t.start, h.now);
  const last = Math.min(t.end, h.now + h.came - 1);
  for (let line = first; line <= last; line++) {
    const within = t.inside.find((c) => c.alive && c.start <= line && line <= c.end);
    if (!within) return true;
    line = within.end;
  }
  return false;
}

/** Where a range of lines was before these blocks were applied. Start after end means it did not exist. */
function before(start: number, end: number, hunks: Hunk[]): [number, number] {
  let [s, e] = [start, end];
  let shift = 0;
  let [sDone, eDone] = [false, false];
  for (const h of hunks) {
    const last = h.came ? h.now + h.came - 1 : h.now;
    if (!sDone) {
      if (h.came && h.now <= start && start <= last) { s = h.gone ? h.was : h.was + 1; sDone = true; }
      else if (last >= start) { s = start - shift; sDone = true; }
    }
    if (!eDone) {
      if (h.came && h.now <= end && end <= last) { e = h.gone ? h.was + h.gone - 1 : h.was; eDone = true; }
      else if (last >= end) { e = end - shift; eDone = true; }
    }
    shift += h.came - h.gone;
  }
  return [sDone ? s : start - shift, eDone ? e : end - shift];
}

/**
 * How often and how recently each piece of code changed. Today's line ranges are followed back through every commit,
 * the way `git log -L` does it, so a change counts for the function whose lines it touched, even after the lines
 * around it moved or the file was renamed. Only the first parent of a merge is followed, so a merged branch is one change.
 */
export async function readHistory(root: string, nodes: Node[], now = Date.now()): Promise<Past> {
  const churn = new Map<string, Churn>();
  const uncommitted = new Set<string>();
  const none = (note: string): Past => ({ history: { available: false, commits: 0, shallow: false, since: null, note }, churn, uncommitted });
  let shallow: boolean;
  try {
    shallow = (await git(root, 'rev-parse', '--is-shallow-repository')).trim() === 'true';
  } catch {
    return none('There is no Git history here, so churn is left out of the score');
  }
  const patch = ['--no-ext-diff', '--no-textconv', '--no-color', '-U0', '--inter-hunk-context=0', '-M', '--src-prefix=a/', '--dst-prefix=b/'];
  const log = (merges: string): Promise<string> => git(root, '-c', 'log.showRoot=true', 'log', '--first-parent', merges, `--since=${YEARS}.years`, `-n${MOST}`, '--format=%x00%ct %P', '-p', ...patch, 'HEAD', '--', ...CODE);
  if (!(await git(root, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}').catch(() => ''))) return none('Nothing is committed yet, so churn is left out of the score');
  let text: string;
  let unsaved: string;
  let untracked: string;
  try {
    // Git before 2.31 does not know the long option.
    text = await log('--diff-merges=first-parent').catch(() => log('-m'));
    unsaved = await git(root, 'diff', ...patch, 'HEAD', '--', ...CODE);
    untracked = await git(root, 'ls-files', '-z', '-o', '--exclude-standard');
  } catch (error) {
    return none(`Git could not show its history, so churn is left out of the score: ${(error as Error).message.trim().split('\n').at(-1)}`);
  }
  const commits = text.split('\0').slice(1).map((part): Commit => {
    const end = part.indexOf('\n');
    const [time, ...parents] = (end < 0 ? part : part.slice(0, end)).split(' ').filter(Boolean);
    return { time: Number(time), root: parents.length === 0, sections: end < 0 ? [] : readPatch(part.slice(end + 1)) };
  });

  const files = new Map<string, Tracked[]>();
  for (const n of nodes) {
    if (n.kind === 'file') continue;
    const list = files.get(n.file) ?? [];
    list.push({ id: n.id, start: n.start, end: n.end, inside: [], alive: true });
    files.set(n.file, list);
  }
  for (const list of files.values()) for (const t of list) t.inside = list.filter((c) => c !== t && c.start >= t.start && c.end <= t.end && (c.start > t.start || c.end < t.end));

  /** Step every range back across one commit, noting what the commit touched when it counts. */
  const rewind = (sections: Section[], time: number | null): void => {
    const moved: [string, Tracked[]][] = [];
    for (const s of sections) {
      const list = s.to === null ? undefined : files.get(s.to);
      if (!list || s.to === null) continue;
      const hit = time === null ? [] : list.filter((t) => t.alive && s.hunks.some((h) => touches(t, h)));
      for (const t of list) {
        if (!t.alive) continue;
        const [start, end] = s.from === null ? [1, 0] : before(t.start, t.end, s.hunks);
        const written = start > end;
        if (time !== null && (written || hit.includes(t))) {
          const c = churn.get(t.id) ?? { changes: 0, recent: 0, weighted: 0, last: null, born: null };
          const days = Math.max(0, (now / 1000 - time) / DAY);
          c.changes++;
          if (days <= HALF_LIFE) c.recent++;
          c.weighted += 0.5 ** (days / HALF_LIFE);
          c.last ??= time;
          if (written) c.born = time;
          churn.set(t.id, c);
        }
        if (written && time === null) uncommitted.add(t.id);
        if (written) t.alive = false; else [t.start, t.end] = [start, end];
      }
      if (s.from !== s.to) { files.delete(s.to); if (s.from !== null) moved.push([s.from, list.filter((t) => t.alive)]); }
    }
    for (const [name, list] of moved) files.set(name, list);
  };

  // Edits that are not committed yet are not history, but they have moved the lines.
  const fresh = new Set(untracked.split('\0'));
  for (const [file, list] of files) if (fresh.has(file)) { for (const t of list) uncommitted.add(t.id); files.delete(file); }
  rewind(readPatch(unsaved), null);
  let read = 0;
  let since: number | null = null;
  for (const c of commits) {
    // The oldest commit of a shallow clone seems to add every file. That is where the clone stops, not when the code was written.
    if (shallow && c.root) break;
    rewind(c.sections, c.time);
    read++;
    since = c.time;
  }
  for (const c of churn.values()) c.weighted = Math.round(c.weighted * 100) / 100;
  const span = since === null ? '' : ` over ${ago(since, now)}`;
  const note = shallow ? `This is a shallow clone, so only ${read} ${read === 1 ? 'commit' : 'commits'}${span} could be read and churn is undercounted`
    : read === 0 ? `No commit in the last ${YEARS} years changed code` : `Churn is read from ${read} ${read === 1 ? 'commit' : 'commits'}${span}${commits.length === MOST ? ', the most that are read' : ''}`;
  return { history: { available: true, commits: read, shallow, since, note }, churn, uncommitted };
}

/** A length of time in the largest unit that fits, such as "3 days" or "7 months". */
export function ago(time: number, now = Date.now()): string {
  const days = Math.max(0, Math.floor((now / 1000 - time) / DAY));
  const say = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? '' : 's'}`;
  return days < 1 ? 'less than a day' : days < 60 ? say(days, 'day') : days < 730 ? say(Math.round(days / 30.4), 'month') : say(Math.floor(days / 365), 'year');
}
