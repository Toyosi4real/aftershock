import type { Hit, Node, Report } from '../../src/types.ts';

export interface Spot { hit: Hit; node: Node; x: number; y: number }
export interface Sector { file: string; x: number; y: number; left: boolean }
export interface Layout { spots: Spot[]; zones: { distance: number; path: string }[]; sectors: Sector[]; radius: number }

/** Everything further away than this shares the last ring. */
export const LAST = 6;
const GAP = 34;
const TURN = Math.PI * 2;

/**
 * Place every hit on a ring for its distance and in a sector for its file. Zones are drawn like the bands on an
 * earthquake map: each one swells where more code was reached.
 */
export function layOut(report: Report): Layout {
  const all = report.hits.map((hit) => ({ hit, node: report.nodes[hit.id]!, ring: Math.min(hit.distance, LAST) }));
  const centre = all.filter((s) => s.ring === 0);
  const outer = all.filter((s) => s.ring > 0);
  const inner = centre.length < 2 ? 0 : Math.max(24, (centre.length * 26) / TURN);
  const base = (ring: number): number => inner + 24 + ring * 84;

  const files = [...new Set(outer.map((s) => s.node.file))].sort();
  const perRing = (file: string, ring: number) => outer.filter((s) => s.node.file === file && s.ring === ring);
  const rings = [...new Set(outer.map((s) => s.ring))].sort((a, b) => a - b);
  const need = new Map(files.map((f) => [f, Math.max(...rings.map((r) => (perRing(f, r).length * GAP) / base(r))) + 0.05]));
  const total = [...need.values()].reduce((a, b) => a + b, 0);
  const grow = Math.max(1, total / TURN);
  const radiusOf = (ring: number): number => (ring === 0 ? inner : base(ring) * grow);

  const spots: Spot[] = centre.map((s, i) => ({ ...s, x: Math.cos((i / centre.length) * TURN) * inner, y: Math.sin((i / centre.length) * TURN) * inner }));
  const angles = new Map<number, number[]>();
  const sectors: Sector[] = [];
  const edge = radiusOf(rings.at(-1) ?? 0) + 62;
  let at = -Math.PI / 2;
  for (const file of files) {
    const width = (need.get(file)! / total) * TURN;
    for (const ring of rings) {
      const own = perRing(file, ring).sort((a, b) => a.node.start - b.node.start);
      own.forEach((s, i) => {
        const angle = at + (width * (i + 0.5)) / own.length;
        angles.set(ring, [...(angles.get(ring) ?? []), angle]);
        spots.push({ hit: s.hit, node: s.node, x: Math.cos(angle) * radiusOf(ring), y: Math.sin(angle) * radiusOf(ring) });
      });
    }
    const middle = at + width / 2;
    sectors.push({ file, x: Math.cos(middle) * edge, y: Math.sin(middle) * edge, left: Math.cos(middle) < 0 });
    at += width;
  }
  spread(sectors.filter((s) => s.left));
  spread(sectors.filter((s) => !s.left));

  const zones = [0, ...rings].map((ring) => ({ distance: ring, path: contour(radiusOf(ring) + (ring === 0 ? 30 : 0), ring === 0 ? [] : angles.get(ring)!) }));
  return { spots, zones, sectors, radius: edge + 20 };
}

/** Push file names on the same side apart until none overlap. */
function spread(side: Sector[]): void {
  side.sort((a, b) => a.y - b.y);
  for (let i = 1; i < side.length; i++) side[i]!.y = Math.max(side[i]!.y, side[i - 1]!.y + 20);
  const shift = side.length ? (side.at(-1)!.y + side[0]!.y) / 2 : 0;
  if (side.length > 12) for (const s of side) s.y -= shift;
}

function contour(radius: number, hits: number[]): string {
  const points = Array.from({ length: 120 }, (_, i): [number, number] => {
    const angle = (i / 120) * TURN;
    const near = hits.reduce((sum, h) => { const d = Math.abs(((angle - h + Math.PI * 3) % TURN) - Math.PI); return sum + Math.exp(-((d / 0.3) ** 2)); }, 0);
    const r = hits.length ? radius - 26 + 62 * (1 - Math.exp(-1.6 * near)) : radius;
    return [Math.cos(angle) * r, Math.sin(angle) * r];
  });
  const middle = (a: [number, number], b: [number, number]): string => `${((a[0] + b[0]) / 2).toFixed(1)} ${((a[1] + b[1]) / 2).toFixed(1)}`;
  return `M${middle(points.at(-1)!, points[0]!)}${points.map((p, i) => `Q${p[0].toFixed(1)} ${p[1].toFixed(1)} ${middle(p, points[(i + 1) % points.length]!)}`).join('')}Z`;
}

/** From the change to one hit, in the order the shock travels. */
export function route(report: Report, id: string): Hit[] {
  const hits = new Map(report.hits.map((h) => [h.id, h]));
  const steps: Hit[] = [];
  for (let h = hits.get(id); h && !steps.includes(h); h = h.via === null ? undefined : hits.get(h.via)) steps.unshift(h);
  return steps;
}
