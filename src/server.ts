import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { narrow } from './faultlines.ts';
import { git } from './git.ts';
import type { Project } from './project.ts';

const DIST = path.resolve(import.meta.dirname, '../web/dist');
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };
const HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store'
};

/** Longer code is cut short, and the page says by how much. */
const MOST_LINES = 400;

/** Serves the map and its data to this computer only. It can read the project and change nothing. */
export function createServer(project: Project, dist = DIST): http.Server {
  const answers: Record<string, (q: URLSearchParams) => Promise<unknown>> = {
    '/api/info': async () => {
      const [version, graph, branch, refs, log] = await Promise.all([
        project.version(), project.graph(),
        git(project.root, 'branch', '--show-current').catch(() => ''),
        git(project.root, 'for-each-ref', '--format=%(refname:short)', '--sort=-committerdate', '--count=12', 'refs/heads').catch(() => ''),
        git(project.root, 'log', '-12', '--format=%h%x09%s').catch(() => '')
      ]);
      const nodes = [...graph.nodes.values()];
      return {
        name: path.basename(project.root), root: project.root, version, code: nodes.filter((n) => n.kind !== 'test' && n.kind !== 'file').length, tests: nodes.filter((n) => n.kind === 'test').length,
        files: new Set(nodes.map((n) => n.file)).size, branch: branch.trim(), branches: refs.split('\n').filter(Boolean),
        commits: log.split('\n').filter(Boolean).map((l) => ({ id: l.slice(0, l.indexOf('\t')), title: l.slice(l.indexOf('\t') + 1) }))
      };
    },
    '/api/version': async () => ({ version: await project.version() }),
    '/api/changes': (q) => project.compare(q.get('base') || 'HEAD'),
    '/api/what-if': (q) => project.whatIf(q.getAll('id')),
    '/api/fault-lines': async (q) => narrow(await project.faultLines(), project.root, q.getAll('q').filter(Boolean), Math.min(500, Math.max(1, Number(q.get('limit')) || 100))),
    '/api/search': async (q) => (await project.graph()).search(q.get('q') ?? '', 30),
    '/api/code': async (q) => {
      const node = (await project.graph()).nodes.get(q.get('id') ?? '');
      if (!node) throw new Error('That code no longer exists');
      const lines = (await fs.readFile(path.join(project.root, node.file), 'utf8')).split('\n');
      const first = Math.max(1, node.start);
      // A file's last line break is not a line of its own.
      const last = Math.min(node.end, lines.at(-1) === '' ? lines.length - 1 : lines.length);
      const shown = lines.slice(first - 1, Math.min(last, first + MOST_LINES - 1));
      return { first, lines: shown, more: Math.max(0, last - first + 1 - shown.length) };
    }
  };
  return http.createServer(async (request, response) => {
    const send = (status: number, type: string, body: string | Buffer): void => { response.writeHead(status, { ...HEADERS, 'content-type': type }).end(body); };
    // A page on another site must not be able to read source code through a name that points here.
    if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(request.headers.host ?? '')) return send(403, 'text/plain', 'Open this page through localhost');
    if (request.method !== 'GET') return send(405, 'text/plain', 'Only GET is supported');
    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const make = Object.hasOwn(answers, url.pathname) ? answers[url.pathname] : undefined;
      if (make) {
        try { return send(200, 'application/json', JSON.stringify(await make(url.searchParams))); } catch (error) { return send(400, 'application/json', JSON.stringify({ error: (error as Error).message })); }
      }
      const file = path.join(dist, url.pathname === '/' ? 'index.html' : path.normalize(decodeURIComponent(url.pathname)));
      if (!file.startsWith(dist + path.sep)) return send(404, 'text/plain', 'Not found');
      return send(200, TYPES[path.extname(file)] ?? 'application/octet-stream', await fs.readFile(file));
    } catch {
      // "open" on its own does not build the page, so a fresh clone has nothing to show yet.
      if (request.url === '/' && !(await fs.stat(path.join(dist, 'index.html')).catch(() => undefined))) return send(503, 'text/plain; charset=utf-8', 'The map has not been built yet. Run "npm run build", then reload this page.');
      return send(404, 'text/plain', 'Not found');
    }
  });
}
