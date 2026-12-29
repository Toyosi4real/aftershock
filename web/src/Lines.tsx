import { useEffect, useRef, useState } from 'react';
import type { FaultLine, FaultLines } from '../../src/types.ts';
import { many } from '../../src/text.ts';
import { api } from './api.ts';

const two = (n: number): string => n.toFixed(2);
/** The share of the score's scale that comes from what depends on the code, and from how often it changes. */
export const shares = (l: FaultLine, history: boolean): [number, number] => (history ? [60 * l.reach.value * l.cover.exposure, 40 * l.churn.value * l.cover.exposure] : [100 * l.reach.value * l.cover.exposure, 0]);
export const cover = (l: FaultLine): string => (l.cover.nearest === null ? 'no test' : `${l.cover.sure ? '' : 'possible '}test ${many(l.cover.nearest, 'step')} away`);

/** The ranked list of where a change is most dangerous. The map beside it shows the ring of the chosen entry. */
export function Lines({ all, at, onPick, onOpen }: { all: FaultLines; at: string | null; onPick(id: string): void; onOpen(id: string): void }) {
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<FaultLines | null>(null);
  const list = useRef<HTMLOListElement>(null);
  // The page holds the top of the ranking. A filter may match entries further down, so the server is asked.
  useEffect(() => {
    const q = query.trim();
    if (!q) { setFound(null); return; }
    let live = true;
    const timer = setTimeout(() => api.lines(q).then((f) => { if (live) setFound(f); }, () => {}), 120);
    return () => { live = false; clearTimeout(timer); };
  }, [query, all]);
  // Only where the list scrolls by itself. On a narrow screen this would pull the whole page away from the map.
  useEffect(() => { if (!matchMedia('(max-width: 860px)').matches) list.current?.querySelector('.on')?.scrollIntoView({ block: 'nearest' }); }, [at]);
  const shown = query.trim() ? found : all;
  const history = all.history.available;
  return (
    <section className="findings lines" aria-label="Fault lines">
      <div className="verdict">
        <h1>Fault lines</h1>
        <p>Where a change is most dangerous, before anyone makes one. {many(all.total, 'piece')} of code, ranked.</p>
      </div>
      <div className="key">
        <span><i className="meter"><i style={{ width: '100%' }} /></i>Reach</span>
        {history && <span><i className="meter"><i className="churn" style={{ width: '100%' }} /></i>Churn</span>}
        <span className="sum">{all.formula.replace('score = ', '')}</span>
      </div>
      <label className="sift"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.500" /><path d="M10.500 10.500L14 14" /></svg><input type="search" placeholder="Filter by file or name" aria-label="Filter by file or name" value={query} onChange={(e) => setQuery(e.target.value)} /></label>
      <ol className="ranked" ref={list}>
        {shown?.lines.map((l) => {
          const [reach, churn] = shares(l, history);
          const on = l.id === at;
          return (
            <li key={l.id} className={on ? 'on' : ''}>
              <button onClick={() => onPick(l.id)} aria-current={on || undefined}>
                <b title={`Number ${l.rank} of ${all.total}`}>{l.score}</b>
                <span>
                  <strong>{l.node.name}</strong><small>{l.node.file}:{l.node.start}</small>
                  <i className="meter" role="img" aria-label={`Score ${l.score} of 100`}><i style={{ width: `${reach}%` }} /><i className="churn" style={{ width: `${churn}%` }} /></i>
                  <em>{l.why}</em>
                </span>
              </button>
              {on && (
                <div className="parts">
                  <Part name="Reach" value={l.reach.value} note={`${many(l.reach.places, 'place')} and ${many(l.reach.tests, 'test')} depend on it`} />
                  {history && <Part name="Churn" value={l.churn.value} tone="churn" note={`${many(l.churn.changes, 'change')}, ${l.churn.recent} in the last ${all.days} days`} />}
                  <Part name="Exposure" value={l.cover.exposure} tone={l.cover.nearest === null ? 'bare' : ''} note={l.cover.nearest === null ? 'no test reaches it' : cover(l)} />
                  <p className="sum">{history ? `(0.6 × ${two(l.reach.value)} + 0.4 × ${two(l.churn.value)}) × ${two(l.cover.exposure)}` : `${two(l.reach.value)} × ${two(l.cover.exposure)}`} = <b>{l.score}</b> of 100, number {l.rank} of {all.total}</p>
                  <button className="main" onClick={() => onOpen(l.id)}>See everything it could break</button>
                </div>
              )}
            </li>
          );
        })}
        {shown && shown.lines.length === 0 && <li className="note">{all.total === 0 ? 'No functions, classes or constants were read.' : 'No code matches that.'}</li>}
        {shown && shown.matched > shown.lines.length && <li className="note">and {shown.matched - shown.lines.length} more further down. Filter to find them.</li>}
      </ol>
      <footer>
        <p className="note">{all.history.note}. The score is a rule of thumb for where to be careful, not a forecast of bugs.</p>
        {all.warnings.map((w) => <p key={w} className="note">{w}</p>)}
      </footer>
    </section>
  );
}

function Part({ name, value, note, tone = '' }: { name: string; value: number; note: string; tone?: string }) {
  return <div className={`part ${tone}`}><span>{name}</span><i className="meter"><i className={tone} style={{ width: `${value * 100}%` }} /></i><b>{two(value)}</b><small>{note}</small></div>;
}
