import { useCallback, useEffect, useRef, useState } from 'react';
import type { FaultLines, Report } from '../../src/types.ts';
import { label, many } from '../../src/text.ts';
import { api, readFocus, sinceWords, writeFocus, type Focus, type Info } from './api.ts';
import { Detail } from './Detail.tsx';
import { Lines, cover } from './Lines.tsx';
import { Quake } from './Quake.tsx';
import { Search } from './Search.tsx';

const TABS = ['code', 'tests', 'changes'] as const;
type Tab = typeof TABS[number];
/** Both keys open the search everywhere, but only Apple keyboards have a ⌘ to show. */
const APPLE = /Mac|iPhone|iPad/.test(navigator.platform);
const SHORTCUT = APPLE ? '⌘K' : 'Ctrl K';

export function App() {
  const [info, setInfo] = useState<Info | null>(null);
  const [focus, setFocus] = useState<Focus>(readFocus);
  const [report, setReport] = useState<Report | null>(null);
  const [lines, setLines] = useState<FaultLines | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [error, setError] = useState('');
  // Kept apart from other errors, because this one ends by itself when Aftershock is started again.
  const [lost, setLost] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [pointed, setPointed] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [version, setVersion] = useState('');

  const go = useCallback((next: Focus): void => {
    setSearching(false); setSelected(null); setPointed(null); location.hash = writeFocus(next);
    // On a narrow screen the map sits above the list, so bring the chosen entry's ring into view.
    if ('lines' in next && matchMedia('(max-width: 860px)').matches) scrollTo({ top: 0, behavior: 'smooth' });
  }, []);
  useEffect(() => {
    const changed = (): void => { setFocus(readFocus()); setSelected(null); };
    const key = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setSearching(true); }
      // Escape inside the search only closes the search, and leaves the open detail alone.
      if (e.key === 'Escape' && !document.querySelector('dialog[open]')) setSelected(null);
    };
    addEventListener('hashchange', changed);
    addEventListener('keydown', key);
    return () => { removeEventListener('hashchange', changed); removeEventListener('keydown', key); };
  }, []);
  // Follow the files on disk, so the map moves as code is edited.
  useEffect(() => {
    const look = (): void => { if (!document.hidden) api.version().then((v) => { setVersion(v.version); setLost(''); }, (e: Error) => setLost(e.message)); };
    look();
    const timer = setInterval(look, 2500);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!version) return;
    let live = true;
    const ranked = api.lines();
    // The fault lines show the ring of one entry: the one asked for, or the most dangerous. A name that has gone falls back to the top.
    const ring = 'lines' in focus ? ranked.then(async (l): Promise<[string | null, Report | null]> => {
      const top = l.lines[0]?.id ?? null;
      const want = focus.lines ?? top;
      if (want === null) return [null, null];
      return api.report({ ids: [want] }).then((r): [string, Report] => [want, r], async () => (top === null ? [null, null] : [top, await api.report({ ids: [top] })]));
    }) : api.report(focus).then((r): [null, Report] => [null, r]);
    Promise.all([api.info(), ring, ranked]).then(([i, [at, r], l]) => {
      if (!live) return;
      setInfo(i); setReport(r); setLines(l); setChosen(at); setError('');
      setSelected((id) => (id && r?.nodes[id] ? id : null));
      setPointed(null);
    }, (e: Error) => { if (live) { setError(e.message); setReport(null); setLines(null); } });
    return () => { live = false; };
  }, [version, focus]);

  // With several projects open, the tabs of the browser say which is which.
  useEffect(() => { document.title = info ? `${info.name} · Aftershock` : 'Aftershock'; }, [info?.name]);
  const ranking = 'lines' in focus;
  const calm = !ranking && report !== null && report.changes.length === 0;
  const since = 'base' in focus ? focus.base : null;
  // The other branches, to compare with the point where this one left them and not with work they have had since.
  const forks = info ? info.branches.filter((b) => b !== info.branch) : [];
  return (
    <div className={`app ${selected ? 'open' : ''} ${calm ? 'calm' : ''} ${ranking ? 'ranking' : ''}`}>
      <header className="top">
        <button className="brand" onClick={() => go({ base: 'HEAD' })}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="11" /><circle cx="12" cy="12" r="7" /><circle cx="12" cy="12" r="3" /></svg>Aftershock</button>
        {info && <span className="project">{info.name}</span>}
        <button className="find" onClick={() => setSearching(true)}><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.500" /><path d="M10.500 10.500L14 14" /></svg>What if this changed...<kbd>{SHORTCUT}</kbd></button>
        <button className={`lens ${ranking ? 'on' : ''}`} aria-pressed={ranking} aria-label="Fault lines" title="Where a change is most dangerous" onClick={() => go(ranking ? { base: 'HEAD' } : { lines: null })}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 2.500l4.500 3-2.500 3 5.500 1.500-1.500 3 5.500 1" /></svg><span>Fault lines</span></button>
        {info && (
          <label className="since"><span>Compare with</span>
            <select value={since ?? ''} onChange={(e) => go({ base: e.target.value })}>
              {since === null && <option value="">{ranking ? 'No comparison' : 'An imagined change'}</option>}
              <option value="HEAD">Last commit</option>
              {since && since !== 'HEAD' && !info.branches.includes(since) && !forks.some((b) => `${b}...` === since) && !info.commits.some((c) => c.id === since) && <option value={since}>{since}</option>}
              <optgroup label="Branches">{info.branches.map((b) => <option key={b}>{b}</option>)}</optgroup>
              {forks.length > 0 && <optgroup label="Only this branch's work">{forks.map((b) => <option key={b} value={`${b}...`}>where it left {b}</option>)}</optgroup>}
              <optgroup label="Commits">{info.commits.map((c) => <option key={c.id} value={c.id}>{c.id} {c.title.slice(0, 60)}</option>)}</optgroup>
            </select>
          </label>
        )}
      </header>
      {(lost || error) && <p className="error" role="alert">{lost || error}</p>}
      {report && (ranking ? lines !== null : !calm) && <Quake report={report} selected={selected} pointed={pointed} onPoint={setPointed} onSelect={setSelected} />}
      {ranking && lines && <Lines all={lines} at={chosen} onPick={(id) => go({ lines: id })} onOpen={(id) => go({ ids: [id] })} />}
      {report && !calm && !ranking && <Findings report={report} root={info?.root ?? ''} selected={selected} onPoint={setPointed} onSelect={setSelected} />}
      {report && calm && info && <Calm info={info} lines={lines} since={since ?? 'HEAD'} untraced={report.untraced} unread={report.unread} warnings={report.warnings} onPick={(id) => go({ lines: id })} />}
      {(ranking ? !lines : !report) && !error && !lost && <p className="loading">Reading the code...</p>}
      {report && selected && report.nodes[selected] && <Detail report={report} id={selected} onSelect={setSelected} onWhatIf={(id) => go({ ids: [id] })} onClose={() => setSelected(null)} />}
      {searching && <Search onPick={(id) => go({ ids: [id] })} onClose={() => setSearching(false)} />}
    </div>
  );
}

function Findings({ report, root, selected, onPoint, onSelect }: { report: Report; root: string; selected: string | null; onPoint(id: string | null): void; onSelect(id: string): void }) {
  const [tab, setTab] = useState<Tab>('code');
  const kindOf = (id: string) => report.nodes[id]!.kind;
  const code = report.hits.filter((h) => h.distance > 0 && kindOf(h.id) !== 'test');
  const tests = report.hits.filter((h) => report.tests.includes(h.id));
  const changed = report.hits.filter((h) => h.distance === 0);
  // The unread ones have a warning of their own.
  const others = report.untraced.filter((f) => !report.unread.includes(f));
  const imagined = !report.title.startsWith('Changes since');
  const lists: Record<Tab, typeof code> = { code, tests, changes: changed };
  return (
    <section className="findings">
      <div className="verdict">
        <h1>{code.length === 0 ? (report.unread.length > 0 ? 'Not everything could be read' : 'Nothing else depends on this') : `${many(code.length, 'place')} could break`}</h1>
        <p>{imagined ? report.title : `${many(report.changes.length, 'change')} since ${sinceWords(report.title.slice(14))}`}. {report.tests.length === 0 ? 'No test would notice.' : `${report.tests.length} of ${report.totalTests} tests would notice.`}</p>
      </div>
      {report.unread.length > 0 && <div className="warn"><strong>{many(report.unread.length, 'changed code file')} could not be read</strong><span>What {report.unread.length === 1 ? 'it' : 'they'} could break is missing here: {report.unread.slice(0, 3).join(', ')}{report.unread.length > 3 && ` and ${report.unread.length - 3} more`}</span></div>}
      {report.unwatched.length > 0 && <div className="warn"><strong>No test reaches {report.unwatched.length === 1 ? 'this change' : `${report.unwatched.length} changes`}</strong>{report.unwatched.slice(0, 4).map((id) => <button key={id} onClick={() => onSelect(id)}>{label(report.nodes[id]!)}</button>)}{report.unwatched.length > 4 && <span>and {report.unwatched.length - 4} more</span>}</div>}
      <div className="tabs" role="tablist" aria-label="What the change reaches" onKeyDown={(e) => {
        // The arrow keys move between tabs, as they do in any set of tabs, and Tab goes on to the list.
        const next = e.key === 'ArrowRight' ? TABS[(TABS.indexOf(tab) + 1) % TABS.length] : e.key === 'ArrowLeft' ? TABS[(TABS.indexOf(tab) + TABS.length - 1) % TABS.length] : e.key === 'Home' ? TABS[0] : e.key === 'End' ? TABS.at(-1) : undefined;
        if (!next) return;
        e.preventDefault();
        setTab(next);
        e.currentTarget.querySelector<HTMLElement>(`#tab-${next}`)?.focus();
      }}>{([['code', 'Could break', code.length], ['tests', 'Tests', tests.length], ['changes', 'Changed', changed.length]] as const).map(([id, name, n]) => <button key={id} id={`tab-${id}`} role="tab" aria-selected={tab === id} aria-controls="reached" tabIndex={tab === id ? 0 : -1} onClick={() => setTab(id)}>{name} <b>{n}</b></button>)}</div>
      <div className="list" id="reached" role="tabpanel" aria-labelledby={`tab-${tab}`}><ul>
        {lists[tab].map((h) => (
          <li key={h.id}><button className={selected === h.id ? 'on' : ''} onClick={() => onSelect(h.id)} onPointerEnter={() => onPoint(h.id)} onPointerLeave={() => onPoint(null)}>
            <i style={{ background: `var(--heat-${Math.min(6, h.distance)})` }} title={h.distance === 0 ? 'Changed' : `${many(h.distance, 'step')} away`}>{h.distance}</i>
            <span><strong>{label(report.nodes[h.id]!)}</strong><small>{report.nodes[h.id]!.file}:{report.nodes[h.id]!.start}{h.sure ? '' : ', possible'}</small></span>
          </button></li>
        ))}
        {lists[tab].length === 0 && <li className="note">{tab === 'tests' ? 'No test leads here. A mistake would go unseen.' : 'Nothing here.'}</li>}
      </ul></div>
      {(report.commands.length > 0 || others.length > 0 || report.warnings.length > 0) && (
        <footer>
          {report.commands.length > 0 && <Commands commands={report.commands} root={root} />}
          {others.length > 0 && <p className="note" title={others.join('\n')}>{many(others.length, 'other changed file')} cannot be traced, such as {others[0]}.</p>}
          {report.warnings.map((w) => <p key={w} className="note">{w}</p>)}
        </footer>
      )}
    </section>
  );
}

function Commands({ commands, root }: { commands: string[]; root: string }) {
  const [said, setSaid] = useState('');
  const shown = useRef<HTMLPreElement>(null);
  const text = commands.join('\n');
  const say = (words: string, time: number): void => { setSaid(words); setTimeout(() => setSaid(''), time); };
  const copy = (): void => {
    // A browser may refuse to copy, for one when the page is not in front. The command is then selected, so one more key copies it.
    (navigator.clipboard?.writeText(text) ?? Promise.reject(new Error('No clipboard'))).then(() => say('Copied', 1500), () => {
      getSelection()?.selectAllChildren(shown.current!);
      say(`Selected. Press ${APPLE ? '⌘C' : 'Ctrl C'} to copy`, 4000);
    });
  };
  return (
    <div className="run">
      <pre ref={shown}>{text}</pre>
      <button className="main" onClick={copy}><span aria-live="polite">{said || 'Copy test command'}</span></button>
      <p className="note">Run it in {root}</p>
    </div>
  );
}

/** With no changes there is no quake to show, so show where one would do the most damage. */
function Calm({ info, lines, since, untraced, unread, warnings, onPick }: { info: Info; lines: FaultLines | null; since: string; untraced: string[]; unread: string[]; warnings: string[]; onPick(id: string | null): void }) {
  const faults = lines?.lines.slice(0, 9) ?? [];
  return (
    <main className="quiet">
      <h1>{unread.length > 0 ? 'Not everything could be read' : 'All quiet'}</h1>
      {unread.length > 0 ? <>
        <p className="lead">{many(unread.length, 'changed code file')} could not be read, so what could break is not known. Run every test.</p>
        <ul className="unread">{(warnings.length > 0 ? warnings : unread).slice(0, 6).map((w) => <li key={w}>{w}</li>)}</ul>
      </> : <p className="lead">No code has changed since {sinceWords(since)}. {untraced.length > 0 && `${many(untraced.length, 'other file')} changed, such as ${untraced[0]}. `}Edit a file and the map appears here.</p>}
      {faults.length > 0 && <><h2>Where a change is most dangerous</h2>
      <ol className="faults">{faults.map((f) => (
        <li key={f.id}><button onClick={() => onPick(f.id)} title={f.why}>
          <span><strong>{f.node.name}</strong><small>{f.node.file}:{f.node.start}</small></span>
          <span className="bar"><i style={{ width: `${f.score}%` }} /></span>
          <span className="reach">{many(f.reach.places, 'place')}</span>
          <span className={f.cover.nearest === null ? 'cover none' : 'cover'}>{cover(f)}</span>
        </button></li>
      ))}</ol>
      <p className="more"><button onClick={() => onPick(null)}>All {lines!.total} fault lines, with the reasons for each</button></p></>}
      <p className="note">{info.code} pieces of code and {many(info.tests, 'test')} read from {many(info.files, 'file')}.</p>
    </main>
  );
}
