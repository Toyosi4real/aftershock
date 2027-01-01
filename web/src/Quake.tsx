import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import type { Report } from '../../src/types.ts';
import { label, many } from '../../src/text.ts';
import { LAST, layOut, route, type Layout, type Spot } from './layout.ts';

interface View { x: number; y: number; scale: number }

/** The map: changes at the centre, everything that depends on them on rings around it. */
export function Quake({ report, selected, pointed, onPoint, onSelect }: { report: Report; selected: string | null; pointed: string | null; onPoint(id: string | null): void; onSelect(id: string | null): void }) {
  const layout = useMemo(() => layOut(report), [report]);
  const box = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [moved, setMoved] = useState<View | null>(null);
  const drag = useRef<{ x: number; y: number; view: View; far: boolean } | null>(null);
  /** Fingers on the map, and where two of them were when the second came down. */
  const fingers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ apart: number; x: number; y: number; view: View } | null>(null);
  useEffect(() => {
    const watcher = new ResizeObserver(([e]) => setSize({ width: e!.contentRect.width, height: e!.contentRect.height }));
    watcher.observe(box.current!);
    return () => watcher.disconnect();
  }, []);
  useEffect(() => setMoved(null), [report]);

  const labels = size.width > 700;
  const fit = Math.min(1.35, size.width / ((layout.radius + (labels ? 150 : 10)) * 2), size.height / ((layout.radius + 14) * 2)) || 0.01;
  const view = moved ?? { x: size.width / 2, y: size.height / 2, scale: fit };
  const zoom = (by: number, cx = size.width / 2, cy = size.height / 2): void => setMoved((old) => {
    const v = old ?? view;
    const scale = Math.min(4, Math.max(fit * 0.6, v.scale * by));
    return { scale, x: cx - ((cx - v.x) * scale) / v.scale, y: cy - ((cy - v.y) * scale) / v.scale };
  });
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  useEffect(() => {
    const el = box.current!;
    const wheel = (e: WheelEvent): void => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      zoomRef.current(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0016)), e.clientX - r.left, e.clientY - r.top);
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, []);

  const focus = pointed ?? selected;
  const chain = useMemo(() => new Set(focus ? route(report, focus).map((h) => h.id) : []), [report, focus]);
  const at = useMemo(() => new Map(layout.spots.map((s) => [s.hit.id, s])), [layout]);
  const named = useMemo(() => roomForNames(layout, view, labels ? size.width : 0), [layout, labels, view.scale, view.x, size.width]);

  /** How far apart two fingers are, and the point between them, counted from the corner of the map. */
  const two = (): { apart: number; x: number; y: number } => {
    const [a, b] = [...fingers.current.values()] as [{ x: number; y: number }, { x: number; y: number }];
    const r = box.current!.getBoundingClientRect();
    return { apart: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), x: (a.x + b.x) / 2 - r.left, y: (a.y + b.y) / 2 - r.top };
  };
  const down = (e: PointerEvent): void => {
    if (e.isPrimary) fingers.current.clear();
    fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (fingers.current.size === 2) pinch.current = { ...two(), view };
    drag.current = { x: e.clientX, y: e.clientY, view, far: fingers.current.size > 1 };
  };
  const lift = (e: PointerEvent): void => { fingers.current.delete(e.pointerId); if (fingers.current.size < 2) pinch.current = null; };
  const move = (e: PointerEvent): void => {
    if (fingers.current.has(e.pointerId)) fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const p = pinch.current;
    if (p) {
      const now = two();
      const scale = Math.min(4, Math.max(fit * 0.6, (p.view.scale * now.apart) / p.apart));
      setMoved({ scale, x: now.x - ((p.x - p.view.x) * scale) / p.view.scale, y: now.y - ((p.y - p.view.y) * scale) / p.view.scale });
      return;
    }
    const d = drag.current;
    if (!d) return;
    const [dx, dy] = [e.clientX - d.x, e.clientY - d.y];
    if (!d.far && Math.hypot(dx, dy) < 4) return;
    if (!d.far) box.current!.setPointerCapture(e.pointerId);
    d.far = true;
    setMoved({ ...d.view, x: d.view.x + dx, y: d.view.y + dy });
  };
  const up = (e: PointerEvent): void => {
    const tapped = drag.current?.far === false;
    lift(e);
    // The finger that stays down after a pinch must not pull the map along from where the other one was.
    drag.current = null;
    if (tapped && pointed === null) onSelect(null);
  };

  return (
    <div className={`quake ${focus ? 'focused' : ''}`}>
      <svg ref={box} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={(e) => { lift(e); drag.current = null; }} role="group" aria-label="Map of what the change could reach">
        <g transform={`translate(${view.x} ${view.y}) scale(${view.scale})`}>
          <g key={report.changes.map((c) => c.id).join()}>
            {[...layout.zones].reverse().map((z) => <path key={z.distance} d={z.path} className="zone" style={{ fill: `var(--heat-${z.distance})` }} />)}
            {layout.zones.filter((z) => z.distance > 0).map((z) => <path key={z.distance} d={z.path} className="ring" />)}
            {layout.spots.map((s) => {
              const from = s.hit.via ? at.get(s.hit.via) : undefined;
              return from && <path key={s.hit.id} d={curve(from, s)} className={`route ${s.hit.sure ? '' : 'maybe'} ${chain.has(s.hit.id) ? 'lit' : ''}`} />;
            })}
            {labels && layout.sectors.map((s) => <text key={s.file} x={s.x} y={s.y} className="file" textAnchor={s.left ? 'end' : 'start'} style={{ fontSize: 13 / Math.min(1, view.scale) }}>{short(s.file)}</text>)}
            {layout.spots.map((s) => (
              <g key={s.hit.id} transform={`translate(${s.x} ${s.y})`} role="button" tabIndex={0} aria-label={`${label(s.node)}, ${s.hit.distance === 0 ? 'changed' : `${many(s.hit.distance, 'step')} away`}`}
                className={`spot ${s.node.kind} ${s.hit.distance === 0 ? 'epicentre' : ''} ${chain.has(s.hit.id) ? 'lit' : ''} ${selected === s.hit.id ? 'on' : ''}`}
                onPointerEnter={() => onPoint(s.hit.id)} onPointerLeave={() => onPoint(null)} onFocus={() => onPoint(s.hit.id)} onBlur={() => onPoint(null)}
                onClick={() => { if (!drag.current?.far) onSelect(s.hit.id); }} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(s.hit.id); } }}>
                <circle r="17" className="touch" />
                <Mark spot={s} alone={report.changes.length === 1} />
                {(named.has(s.hit.id) || chain.has(s.hit.id)) && <text className="name" x={s.x < -1 ? -13 : 13} y="4.500" textAnchor={s.x < -1 ? 'end' : 'start'} style={{ fontSize: 13 / Math.min(1.1, view.scale) }}>{clip(s.node.kind === 'file' ? s.node.file.split('/').at(-1)! : s.node.name)}</text>}
              </g>
            ))}
          </g>
        </g>
      </svg>
      <div className="legend">
        <span className="scale" aria-hidden="true">{[0, 1, 2, 3, 4, 5, LAST].map((d) => <i key={d} style={{ background: `var(--heat-${d})` }} />)}</span><span>Near to far</span>
        <span><svg viewBox="-8 -8 16 16"><circle r="5" className="dot" /></svg>Code</span>
        <span><svg viewBox="-8 -8 16 16"><path d={TRIANGLE} className="dot" /></svg>Test</span>
        <span><svg viewBox="-8 -8 16 16"><rect x="-4" y="-4" width="8" height="8" className="dot" /></svg>File loading</span>
        {report.hits.some((h) => !h.sure) && <span><svg className="dashes" viewBox="-12 -8 24 16"><path d="M-12 0H12" className="route maybe lit" /></svg>Possible</span>}
      </div>
      <div className="zoom"><button onClick={() => zoom(1.35)} aria-label="Zoom in">+</button><button onClick={() => zoom(1 / 1.35)} aria-label="Zoom out">−</button><button onClick={() => setMoved(null)} disabled={!moved}>Fit</button></div>
    </div>
  );
}

const TRIANGLE = 'M0 -6.800L6.400 4.600H-6.400Z';

function Mark({ spot, alone }: { spot: Spot; alone: boolean }) {
  if (spot.hit.distance === 0) return <>{alone && <circle r="14" className="wave" />}<circle r="9" className="core" /></>;
  if (spot.node.kind === 'test') return <path d={TRIANGLE} className="dot" />;
  if (spot.node.kind === 'file') return <rect x="-4" y="-4" width="8" height="8" className="dot" />;
  return <circle r="5" className="dot" />;
}

const short = (file: string): string => file.split('/').slice(-2).join('/');
const clip = (name: string): string => (name.length > 34 ? `${name.slice(0, 32)}…` : name);

function curve(a: Spot, b: Spot): string {
  const pull = 0.72;
  return `M${a.x} ${a.y}Q${((a.x + b.x) / 2) * pull} ${((a.y + b.y) / 2) * pull} ${b.x} ${b.y}`;
}

/** Show as many names as fit without touching each other, nearest first. */
function roomForNames({ spots, sectors }: Layout, { scale, x: left }: View, room: number): Set<string> {
  const taken: [number, number, number, number][] = spots.map((s) => [s.x * scale - 6, s.y * scale - 6, s.x * scale + 6, s.y * scale + 6]);
  for (const s of sectors) {
    const wide = short(s.file).length * 7.2;
    taken.push([s.x * scale - (s.left ? wide : 0), s.y * scale - 9, s.x * scale + (s.left ? 0 : wide), s.y * scale + 9]);
  }
  const shown = new Set<string>();
  for (const s of spots) {
    const width = Math.min(33, s.node.name.length) * 7.2 + 4;
    const x = s.x * scale + (s.x < -1 ? -13 * scale - width : 13 * scale);
    const y = s.y * scale;
    const me: [number, number, number, number] = [x, y - 9, x + width, y + 9];
    if (x + left < 0 || x + width + left > room || taken.some((t) => me[0] < t[2] && me[2] > t[0] && me[1] < t[3] && me[3] > t[1])) continue;
    taken.push(me);
    shown.add(s.hit.id);
  }
  return shown;
}
