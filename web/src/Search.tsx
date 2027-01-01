import { useEffect, useRef, useState } from 'react';
import type { Node } from '../../src/types.ts';
import { api } from './api.ts';

/** Find any function, class, type or constant and imagine changing it. */
export function Search({ onPick, onClose }: { onPick(id: string): void; onClose(): void }) {
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<Node[]>([]);
  const [at, setAt] = useState(0);
  // The words the list on screen answers, so "nothing found" waits for the answer.
  const [answered, setAnswered] = useState('');
  // Enter pressed while the answer is still on its way. It is meant for what was typed, not for the list still on screen.
  const [eager, setEager] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { const d = dialog.current!; d.showModal(); return () => d.close(); }, []);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => api.search(query).then((n) => { if (live) { setFound(n); setAt(0); setAnswered(query); } }, () => {}), 70);
    return () => { live = false; clearTimeout(timer); };
  }, [query]);
  useEffect(() => { if (eager && answered === query) { setEager(false); if (found[0]) onPick(found[0].id); } }, [eager, answered, query, found, onPick]);
  useEffect(() => { dialog.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' }); }, [at]);
  return (
    <dialog ref={dialog} className="search" aria-label="Search code" onCancel={onClose} onClick={(e) => { if (e.target === dialog.current) onClose(); }}>
      <input autoFocus role="combobox" aria-expanded={found.length > 0} aria-controls="found" aria-activedescendant={found[at] ? `found-${at}` : undefined} aria-label="Name of a function, class or constant" placeholder="What if this changed..." value={query} onChange={(e) => { setQuery(e.target.value); setEager(false); }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setAt((n) => Math.min(found.length - 1, n + 1)); }
          if (e.key === 'ArrowUp') { e.preventDefault(); setAt((n) => Math.max(0, n - 1)); }
          if (e.key !== 'Enter') return;
          if (answered !== query) setEager(true); else if (found[at]) onPick(found[at].id);
        }} />
      <ul id="found" role="listbox">{found.map((n, i) => <li key={n.id} id={`found-${i}`} role="option" aria-selected={i === at} onPointerMove={() => setAt(i)} onClick={() => onPick(n.id)}><strong>{n.name}</strong><span>{n.file}:{n.start}</span></li>)}</ul>
      {query.trim() && answered === query && found.length === 0 && <p className="note">No code has that name.</p>}
    </dialog>
  );
}
