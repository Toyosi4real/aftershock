import { useCallback, useEffect, useState } from 'react';
import type { Report } from '../../src/types.ts';
import { label, many } from '../../src/text.ts';
import { api, readFocus, writeFocus, type Fault, type Focus, type Info } from './api.ts';
import { Detail } from './Detail.tsx';
import { Quake } from './Quake.tsx';
import { Search } from './Search.tsx';

type Tab = 'code' | 'tests' | 'changes';
/** Both keys open the search everywhere, but only Apple keyboards have a ⌘ to show. */
const SHORTCUT = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K';

export function App() {
  const [info, setInfo] = useState<Info | null>(null);
  const [focus, setFocus] = useState<Focus>(readFocus);
  const [report, setReport] = useState<Report | null>(null);
  const [faults, setFaults] = useState<Fault[]>([]);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [pointed, setPointed] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [version, setVersion] = useState('');

  const go = useCallback((next: Focus): void => { setSearching(false); setSelected(null); setPointed(null); location.hash = writeFocus(next); }, []);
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
    const look = (): void => { if (!document.hidden) api.version().then((v) => setVersion(v.version), (e: Error) => setError(e.message)); };
    look();
    const timer = setInterval(look, 2500);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!version) return;
    let live = true;
    Promise.all([api.info(), api.report(focus), api.faults()]).then(([i, r, f]) => {
      if (!live) return;
      setInfo(i); setReport(r); setFaults(f); setError('');
      setSelected((id) => (id && r.nodes[id] ? id : null));
      setPointed(null);
    }, (e: Error) => { if (live) { setError(e.message); setReport(null); } });
    return () => { live = false; };
  }, [version, focus]);

  const calm = report !== null && report.changes.length === 0;
  const since = 'base' in focus ? focus.base : null;
  return (
    <div className={`app ${selected ? 'open' : ''} ${calm ? 'calm' : ''}`}>
      <header className="top">
        <button className="brand" onClick={() => go({ base: 'HEAD' })}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="11" /><circle cx="12" cy="12" r="7" /><circle cx="12" cy="12" r="3" /></svg>Aftershock</button>
        {info && <span className="project">{info.name}</span>}
        <button className="find" onClick={() => setSearching(true)}><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.500" /><path d="M10.500 10.500L14 14" /></svg>What if this changed...<kbd>{SHORTCUT}</kbd></button>
        {info && (
          <label className="since"><span>Compare with</span>
            <select value={since ?? ''} onChange={(e) => go({ base: e.target.value })}>
              {since === null && <option value="">An imagined change</option>}
              <option value="HEAD">Last commit</option>
              {since && since !== 'HEAD' && !info.branches.includes(since) && !info.commits.some((c) => c.id === since) && <option value={since}>{since}</option>}
              <optgroup label="Branches">{info.branches.map((b) => <option key={b}>{b}</option>)}</optgroup>
              <optgroup label="Commits">{info.commits.map((c) => <option key={c.id} value={c.id}>{c.id} {c.title.slice(0, 60)}</option>)}</optgroup>
            </select>
          </label>
        )}
      </header>
      {error && <p className="error" role="alert">{error}</p>}
      {report && !calm && <Quake report={report} selected={selected} pointed={pointed} onPoint={setPointed} onSelect={setSelected} />}
      {report && !calm && <Findings report={report} selected={selected} onPoint={setPointed} onSelect={setSelected} />}
      {report && calm && info && <Calm info={info} faults={faults} since={since ?? 'HEAD'} untraced={report.untraced} onPick={(id) => go({ ids: [id] })} />}
      {!report && !error && <p className="loading">Reading the code...</p>}
      {report && selected && report.nodes[selected] && <Detail report={report} id={selected} onSelect={setSelected} onWhatIf={(id) => go({ ids: [id] })} onClose={() => setSelected(null)} />}
      {searching && <Search onPick={(id) => go({ ids: [id] })} onClose={() => setSearching(false)} />}
    </div>
  );
}

function Findings({ report, selected, onPoint, onSelect }: { report: Report; selected: string | null; onPoint(id: string | null): void; onSelect(id: string): void }) {
  const [tab, setTab] = useState<Tab>('code');
  const kindOf = (id: string) => report.nodes[id]!.kind;
  const code = report.hits.filter((h) => h.distance > 0 && kindOf(h.id) !== 'test');
  const tests = report.hits.filter((h) => report.tests.includes(h.id));
  const changed = report.hits.filter((h) => h.distance === 0);
  const imagined = !report.title.startsWith('Changes since');
  const lists: Record<Tab, typeof code> = { code, tests, changes: changed };
  return (
    <section className="findings">
      <div className="verdict">
        <h1>{code.length === 0 ? 'Nothing else depends on this' : `${many(code.length, 'place')} could break`}</h1>
        <p>{imagined ? report.title : `${many(report.changes.length, 'change')} since ${report.title.slice(14) === 'HEAD' ? 'the last commit' : report.title.slice(14)}`}. {report.tests.length === 0 ? 'No test would notice.' : `${report.tests.length} of ${report.totalTests} tests would notice.`}</p>
      </div>
      {report.unwatched.length > 0 && <div className="warn"><strong>No test reaches {report.unwatched.length === 1 ? 'this change' : `${report.unwatched.length} changes`}</strong>{report.unwatched.slice(0, 4).map((id) => <button key={id} onClick={() => onSelect(id)}>{label(report.nodes[id]!)}</button>)}{report.unwatched.length > 4 && <span>and {report.unwatched.length - 4} more</span>}</div>}
      <div className="tabs" role="tablist">{([['code', 'Could break', code.length], ['tests', 'Tests', tests.length], ['changes', 'Changed', changed.length]] as const).map(([id, name, n]) => <button key={id} role="tab" aria-selected={tab === id} onClick={() => setTab(id)}>{name} <b>{n}</b></button>)}</div>
      <ul className="list" role="tabpanel">
        {lists[tab].map((h) => (
          <li key={h.id}><button className={selected === h.id ? 'on' : ''} onClick={() => onSelect(h.id)} onPointerEnter={() => onPoint(h.id)} onPointerLeave={() => onPoint(null)}>
            <i style={{ background: `var(--heat-${Math.min(6, h.distance)})` }} title={h.distance === 0 ? 'Changed' : `${many(h.distance, 'step')} away`}>{h.distance}</i>
            <span><strong>{label(report.nodes[h.id]!)}</strong><small>{report.nodes[h.id]!.file}:{report.nodes[h.id]!.start}{h.sure ? '' : ', possible'}</small></span>
          </button></li>
        ))}
        {lists[tab].length === 0 && <li className="note">{tab === 'tests' ? 'No test leads here. A mistake would go unseen.' : 'Nothing here.'}</li>}
      </ul>
      {(report.commands.length > 0 || report.untraced.length > 0 || report.warnings.length > 0) && (
        <footer>
          {report.commands.length > 0 && <Commands commands={report.commands} />}
          {report.untraced.length > 0 && <p className="note" title={report.untraced.join('\n')}>{many(report.untraced.length, 'other changed file')} cannot be traced, such as {report.untraced[0]}.</p>}
          {report.warnings.map((w) => <p key={w} className="note">{w}</p>)}
        </footer>
      )}
    </section>
  );
}

function Commands({ commands }: { commands: string[] }) {
  const [copied, setCopied] = useState(false);
  const text = commands.join('\n');
  return (
    <div className="run">
      <pre>{text}</pre>
      <button className="main" onClick={() => navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}>{copied ? 'Copied' : 'Copy test command'}</button>
    </div>
  );
}

/** With no changes there is no quake to show, so show where one would do the most damage. */
function Calm({ info, faults, since, untraced, onPick }: { info: Info; faults: Fault[]; since: string; untraced: string[]; onPick(id: string): void }) {
  const most = Math.max(1, ...faults.map((f) => f.reach));
  return (
    <main className="quiet">
      <h1>All quiet</h1>
      <p className="lead">No code has changed since {since === 'HEAD' ? 'the last commit' : since}. {untraced.length > 0 && `${many(untraced.length, 'other file')} changed, such as ${untraced[0]}. `}Edit a file and the map appears here.</p>
      {faults.length > 0 && <><h2>Where a mistake would travel furthest</h2>
      <ol className="faults">{faults.map((f) => (
        <li key={f.node.id}><button onClick={() => onPick(f.node.id)}>
          <span><strong>{f.node.name}</strong><small>{f.node.file}:{f.node.start}</small></span>
          <span className="bar"><i style={{ width: `${(f.reach / most) * 100}%` }} /></span>
          <span className="reach">{many(f.reach, 'place')}</span>
          <span className={f.tests ? 'cover' : 'cover none'}>{f.tests ? many(f.tests, 'test') : 'no test'}</span>
        </button></li>
      ))}</ol></>}
      <p className="note">{info.code} pieces of code and {many(info.tests, 'test')} read from {many(info.files, 'file')}.</p>
    </main>
  );
}
