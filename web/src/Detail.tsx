import { useEffect, useRef, useState } from 'react';
import type { Report } from '../../src/types.ts';
import { label, many } from '../../src/text.ts';
import { api, type Code } from './api.ts';
import { route } from './layout.ts';

/** One place on the map: how the change gets there, and its code. */
export function Detail({ report, id, onSelect, onWhatIf, onClose }: { report: Report; id: string; onSelect(id: string): void; onWhatIf(id: string): void; onClose(): void }) {
  const node = report.nodes[id]!;
  const steps = route(report, id);
  const here = steps.at(-1)!;
  const removed = report.changes.find((c) => c.id === id)?.kind === 'removed';
  const [code, setCode] = useState<Code | string | null>(null);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    setCode(null);
    if (removed) setCode('This code was removed.');
    else api.code(id).then((c) => live && setCode(c), (e: Error) => live && setCode(e.message));
    return () => { live = false; };
  }, [id, removed, report]);
  // Closing takes the focused button away, which would send someone on a keyboard back to the top of the page.
  useEffect(() => {
    const opener = document.activeElement;
    return () => { if (document.activeElement === document.body && opener?.isConnected) (opener as HTMLElement | SVGElement).focus({ preventScroll: true }); };
  }, []);
  useEffect(() => { body.current?.querySelector('.used')?.scrollIntoView({ block: 'center' }); }, [code]);

  return (
    <aside className="detail" aria-label={label(node)}>
      <header>
        <div><h2>{node.kind === 'file' ? node.file.split('/').at(-1) : node.name}</h2><p>{node.file}:{node.start}</p></div>
        <button className="icon" onClick={onClose} aria-label="Close"><svg viewBox="0 0 16 16"><path d="M3.500 3.500l9 9m0-9l-9 9" /></svg></button>
      </header>
      {steps.length > 1 && (
        <section>
          <h3>How the change gets here</h3>
          <ol className="steps">{steps.map((s, i) => (
            <li key={s.id} style={{ '--at': `var(--heat-${Math.min(6, s.distance)})` } as React.CSSProperties}>
              <button onClick={() => onSelect(s.id)} disabled={s.id === id}>{label(report.nodes[s.id]!)}</button>
              <span>{i === 0 ? 'changed' : `${s.sure || steps[i - 1]!.sure !== s.sure ? '' : 'possibly '}uses it on line ${s.line}`}</span>
            </li>
          ))}</ol>
          {!here.sure && <p className="note">This route is possible, not certain. It passes through an interface, a matching name, or code started from text.</p>}
        </section>
      )}
      <section className="source" ref={body}>
        {typeof code === 'string' ? <p className="note">{code}</p> : code && <pre>{code.lines.map((line, i) => <div key={i} className={here.distance > 0 && code.first + i === here.line ? 'used' : ''}><i>{code.first + i}</i><code>{line || ' '}</code></div>)}</pre>}
        {typeof code === 'object' && code !== null && code.more > 0 && <p className="note">and {many(code.more, 'more line')}, to line {code.first + code.lines.length + code.more - 1} of {node.file}</p>}
      </section>
      {!removed && here.distance > 0 && node.kind !== 'test' && node.kind !== 'file' && <footer><button className="main" onClick={() => onWhatIf(id)}>What if this changed instead?</button></footer>}
    </aside>
  );
}
