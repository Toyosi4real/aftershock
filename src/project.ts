import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { commandsFor } from './commands.ts';
import { faultLines } from './faultlines.ts';
import { changedFiles, commitOf, git, listFiles, withSnapshot } from './git.ts';
import { Graph, changesBetween } from './graph.ts';
import { readHistory } from './history.ts';
import { many } from './text.ts';
import type { Change, Edge, FaultLines, Facts, Mention, Node, Report } from './types.ts';

const EXTRACTORS = path.resolve(import.meta.dirname, '../extractors');
const SCRIPT = /\.[cm]?[jt]sx?$/;
const SKIP = /(^|\/)(node_modules|vendor|testdata|\.venv|venv|site-packages)\/|(^|\/)(?<!(^|\/)src\/(.*\/)?)(dist|build)\/|\.d\.[cm]?ts$|\.min\.js$/;
/** Changes to these cannot break running code, so they are not worth a warning. */
const HARMLESS = /(?<!(^|\/)[^/]*(requirements|constraints)[^/]*)\.txt$|\.(md|mdx|png|jpe?g|gif|svg|webp|ico|pdf|woff2?)$|(^|\/)(LICENSE|\.gitignore|\.editorconfig)$/i;
const MAX_BYTES = 1 << 20;

const isCode = (file: string): boolean => !SKIP.test(file) && (SCRIPT.test(file) || file.endsWith('.py') || file.endsWith('.go'));

/** Give a language reader its files and wait for the facts. */
export async function ask(command: string, args: string[], input: unknown): Promise<Facts> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d: string) => { err = (err + d).slice(-2000); });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      // A reader that dies without a word still has to say why its files are missing.
      if (code !== 0) reject(new Error(err.trim().split('\n').at(-1) || (signal ? `stopped by ${signal}` : `stopped with code ${code}`)));
      else try { resolve(JSON.parse(out) as Facts); } catch { reject(new Error('gave an unreadable answer')); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  });
}

let python: Promise<string> | undefined;
/**
 * The newest Python that is installed and starts. Each version can read all older code, but not what came after it, and plain
 * `python3` may be far older than the one a project uses. On a Mac without others it is 3.9, which cannot read a `match`.
 */
export function findPython(folders = (process.env.PATH ?? '').split(path.delimiter)): Promise<string> {
  return (async () => {
    const names = (await Promise.all(folders.filter(Boolean).map((f) => fs.readdir(f).catch(() => [] as string[])))).flat();
    const minors = [...new Set(names.flatMap((n) => /^python3\.(\d+)$/.exec(n)?.[1] ?? []))].map(Number).sort((a, b) => b - a);
    const env = { ...process.env, PATH: folders.join(path.delimiter) };
    for (const minor of minors) {
      // A version manager may list a version here that it then refuses to start.
      if (await promisify(execFile)(`python3.${minor}`, ['-I', '-c', 'import ast'], { env }).then(() => true, () => false)) return `python3.${minor}`;
    }
    return 'python3';
  })();
}

let goReader: Promise<string> | undefined;
/** Build the Go reader once per version of its source, and keep it in the user's cache folder. */
function buildGoReader(): Promise<string> {
  return goReader ??= (async () => {
    const source = path.join(EXTRACTORS, 'go');
    const version = createHash('sha1').update(await fs.readFile(path.join(source, 'main.go'))).digest('hex').slice(0, 12);
    const folder = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'aftershock');
    const binary = path.join(folder, `extract-${version}${process.platform === 'win32' ? '.exe' : ''}`);
    try { await fs.access(binary); } catch {
      await fs.mkdir(folder, { recursive: true });
      const partial = `${binary}.${process.pid}`;
      await promisify(execFile)('go', ['build', '-o', partial, '.'], { cwd: source });
      await fs.rename(partial, binary);
    }
    return binary;
  })().catch((e: unknown) => { goReader = undefined; throw e; });
}

/** Read every code file under a folder. A language whose tools are missing becomes a warning, not a failure. */
export async function readFacts(root: string, all: string[]): Promise<Facts> {
  const warnings: string[] = [];
  const files: string[] = [];
  await Promise.all(all.filter(isCode).map(async (f) => {
    const stat = await fs.lstat(path.join(root, f)).catch(() => undefined);
    if (!stat?.isFile()) return;
    if (stat.size > MAX_BYTES) warnings.push(`${f} is larger than 1 MB and was skipped`);
    else files.push(f);
  }));
  files.sort();
  const [scripts, py, go] = [files.filter((f) => SCRIPT.test(f)), files.filter((f) => f.endsWith('.py')), files.filter((f) => f.endsWith('.go'))];
  const optional = async (name: string, list: string[], read: () => Promise<Facts>): Promise<Facts[]> => {
    if (list.length === 0) return [];
    try {
      return [await read()];
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
      warnings.push(`${list.length} ${name} ${list.length === 1 ? 'file was' : 'files were'} not read: ${missing ? `${name} is not installed` : (error as Error).message}`);
      return [];
    }
  };
  const parts = (await Promise.all([
    optional('Python', py, async () => ask(await (python ??= findPython()), ['-I', path.join(EXTRACTORS, 'python/extract.py')], { root, files: py })),
    optional('Go', go, async () => ask(await buildGoReader(), [], { root, files: go })),
    optional('TypeScript', scripts, async () => (await import('./typescript.ts')).readTypeScript(root, scripts))
  ])).flat();
  const facts: Facts = { nodes: parts.flatMap((p) => p.nodes), edges: parts.flatMap((p) => p.edges), warnings: [...warnings, ...parts.flatMap((p) => p.warnings)] };
  facts.edges.push(...calledFromOutside(facts), ...namedInText(facts.nodes, parts.flatMap((p) => p.mentions ?? []), new Map(parts.flatMap((p) => Object.entries(p.defaults ?? {}))), await pages(root, all, files)));
  return facts;
}

/**
 * Some methods are never named in the project because a library calls them, such as `ServeHTTP` or `__exit__`.
 * Whoever uses the class may be relying on them, so the class gets a possible step to each one.
 */
function calledFromOutside({ nodes, edges }: Facts): Edge[] {
  const named = new Set(edges.map((e) => e.to));
  const owners = new Map(nodes.filter((n) => n.kind === 'class' || n.kind === 'type').map((n) => [`${path.posix.dirname(n.file)}#${n.name}`, n.id]));
  return nodes.filter((n) => n.kind === 'method' && !named.has(n.id)).flatMap((n) => {
    // Go methods may live in another file of the same folder, so the folder is enough to find the type.
    const owner = owners.get(`${path.posix.dirname(n.file)}#${n.name.slice(0, n.name.lastIndexOf('.'))}`);
    return owner ? [{ from: owner, to: n.id, line: n.start, sure: false }] : [];
  });
}

/** The code files each web page loads, by the page's path. */
async function pages(root: string, all: string[], code: string[]): Promise<Map<string, string[]>> {
  const known = new Set(code);
  const found = await Promise.all(all.filter((f) => f.endsWith('.html') && !SKIP.test(f)).map(async (page): Promise<[string, string[]]> => {
    const full = path.join(root, page);
    const stat = await fs.lstat(full).catch(() => undefined);
    if (!stat?.isFile() || stat.size > MAX_BYTES) return [page, []];
    const text = (await fs.readFile(full, 'utf8')).replace(/<!--[^]*?-->/g, '');
    const scripts = [...text.matchAll(/<script\b[^>]*?\ssrc\s*=\s*["']?([^"'\s>?#]+)/gi)].map((m) => m[1]!);
    // "/src/main.tsx" is counted from the folder that is served, which is where the page usually is.
    return [page, scripts.map((s) => path.posix.join(path.posix.dirname(page), s)).filter((f) => known.has(f))];
  }));
  return new Map(found.filter(([, scripts]) => scripts.length > 0));
}

/**
 * Programs often start other files by path, even across languages. The path may be relative to the file, the project, or a folder known only when it runs.
 * A web page, or a folder with an index.html, stands for the code the page loads. That is how tests and servers name an interface.
 */
function namedInText(nodes: Node[], mentions: Mention[], defaults: Map<string, string>, pages: Map<string, string[]>): Edge[] {
  const loads = new Map(nodes.filter((n) => n.kind === 'file').map((n) => [n.file, n.id]));
  const known = [...loads.keys(), ...pages.keys()];
  return mentions.flatMap(({ from, text, line }) => {
    const plain = path.posix.normalize(text).replace(/^(\.\.?\/)+/, '');
    const near = path.posix.join(path.posix.dirname(from.slice(0, from.indexOf('#'))), text);
    const places = [near, plain].flatMap((f) => [f, path.posix.join(f, 'index.html')]);
    const named = places.find((f) => loads.has(f) || pages.has(f));
    const endings = !named && plain.includes('/') && /\.\w+$/.test(plain) ? known.filter((f) => f.endsWith(`/${plain}`)) : [];
    const file = named ?? (endings.length === 1 ? endings[0] : undefined);
    if (!file) return [];
    // A program handed a file by its path, such as a test reporter or a plugin, calls what the file exports as its default.
    const targets = pages.get(file)?.map((f) => loads.get(f)) ?? [loads.get(file), defaults.get(file)];
    return targets.flatMap((to) => (to && to !== from ? [{ from, to, line, sure: false }] : []));
  });
}

export class Project {
  readonly root: string;
  #now: { version: string; facts: Promise<Facts> } | undefined;
  #graph: { facts: Facts; graph: Graph } | undefined;
  #past = new Map<string, Promise<Facts>>();
  #lines: { key: string; lines: Promise<FaultLines> } | undefined;

  constructor(root: string) { this.root = root; }

  /** Changes whenever a file is added, removed or saved. */
  async version(): Promise<string> {
    const files = await listFiles(this.root);
    const hash = createHash('sha1');
    const stats = await Promise.all(files.map((f) => fs.lstat(path.join(this.root, f)).catch(() => undefined)));
    files.forEach((f, i) => hash.update(`${f}\0${stats[i]?.mtimeMs}\0${stats[i]?.size}\0`));
    return hash.digest('hex').slice(0, 16);
  }

  async facts(): Promise<Facts> {
    const version = await this.version();
    if (this.#now?.version !== version) {
      const facts = listFiles(this.root).then((files) => readFacts(this.root, files));
      this.#now = { version, facts };
      facts.catch(() => { this.#now = undefined; });
    }
    return this.#now!.facts;
  }

  /** Kept with the facts it is made from, because a search asks for it at every letter that is typed. */
  async graph(): Promise<Graph> {
    const facts = await this.facts();
    if (this.#graph?.facts !== facts) this.#graph = { facts, graph: new Graph(facts) };
    return this.#graph.graph;
  }

  #factsAt(commit: string): Promise<Facts> {
    let facts = this.#past.get(commit);
    if (!facts) {
      facts = withSnapshot(this.root, commit, async (folder) => {
        const entries = await fs.readdir(folder, { recursive: true, withFileTypes: true });
        return readFacts(folder, entries.filter((e) => e.isFile()).map((e) => path.relative(folder, path.join(e.parentPath, e.name)).split(path.sep).join('/')));
      });
      this.#past.set(commit, facts);
      facts.catch(() => this.#past.delete(commit));
      if (this.#past.size > 4) this.#past.delete(this.#past.keys().next().value!);
    }
    return facts;
  }

  /** What the working folder's changes since a commit could break. */
  async compare(base = 'HEAD'): Promise<Report> {
    const commit = await commitOf(this.root, base);
    const [now, before, files] = await Promise.all([this.facts(), this.#factsAt(commit), changedFiles(this.root, commit)]);
    const touched = new Set(files);
    // A file that could be read on one side only would look added or removed as a whole, so trust Git about which files changed.
    const changes = changesBetween(before, now).filter((c) => touched.has(c.node.file));
    const there = await Promise.all(files.map((f) => fs.lstat(path.join(this.root, f)).then((s) => s.isFile(), () => false)));
    // Code that loads a file fails as a whole when that file is gone, whatever it used from it. Code that changed as well
    // may have stopped loading it, so only what stayed the same counts. Go loads folders, not files.
    const loaded = new Map(before.nodes.filter((n) => n.kind === 'file').map((n) => [n.id, n]));
    const gone = new Set(files.filter((f, i) => !there[i] && !f.endsWith('.go')));
    const broken = before.edges.filter((e) => gone.has(loaded.get(e.to)?.file ?? '') && !touched.has(e.from.slice(0, e.from.indexOf('#'))));
    for (const id of new Set(broken.map((e) => e.to))) changes.push({ id, kind: 'removed', node: loaded.get(id)! });
    const removed = new Map(changes.filter((c) => c.kind === 'removed').map((c) => [c.id, c.node]));
    const graph = new Graph({ nodes: [...now.nodes, ...removed.values()], edges: [...now.edges, ...before.edges.filter((e) => removed.has(e.to) && !loaded.has(e.to)), ...broken] });
    // Changed code that could not be read, for a mistake in it or a missing language, must not drop out of the report unseen.
    const read = new Set(now.nodes.map((n) => n.file));
    const unread = files.filter((f, i) => isCode(f) && there[i] && !read.has(f));
    const untraced = files.filter((f) => unread.includes(f) || (!isCode(f) && !HARMLESS.test(f)));
    // With code nobody could read, saying that nothing has changed would be a guess.
    const title = changes.length > 0 ? `Changes since ${base}` : unread.length > 0 ? `${many(unread.length, 'changed code file')} could not be read, so what could break is not known` : 'Nothing that can break has changed';
    return this.#report(title, graph, changes, untraced, unread, now.warnings);
  }

  /** What could break if these were changed. */
  async whatIf(ids: string[]): Promise<Report> {
    if (ids.length === 0) throw new Error('Say which code would change');
    const [facts, graph] = [await this.facts(), await this.graph()];
    const changes = ids.map((id): Change => {
      const node = graph.nodes.get(id);
      if (!node) throw new Error(`There is no code called "${id}"`);
      return { id, kind: 'edited', node };
    });
    // A whole file can hold a hundred names, which is no longer a title.
    const named = changes.filter((c) => c.node.kind !== 'file' || changes.length === 1).map((c) => (c.node.kind === 'file' ? c.node.file : c.node.name));
    const title = named.length > 4 ? `${named.slice(0, 3).join(', ')} and ${named.length - 3} more` : named.join(', ');
    return this.#report(`If ${title} changed`, graph, changes, [], [], facts.warnings);
  }

  /** Where the code is most dangerous to change, before anything has changed. */
  async faultLines(): Promise<FaultLines> {
    // A commit changes the history without changing a file, so the answer belongs to both.
    const key = `${await this.version()} ${await git(this.root, 'rev-parse', '--verify', '--quiet', 'HEAD').catch(() => '')}`;
    if (this.#lines?.key !== key) {
      const lines = this.facts().then(async (facts) => faultLines(path.basename(this.root), await this.graph(), await readHistory(this.root, facts.nodes), facts.warnings));
      this.#lines = { key, lines };
      lines.catch(() => { this.#lines = undefined; });
    }
    return this.#lines!.lines;
  }

  #report(title: string, graph: Graph, changes: Change[], untraced: string[], unread: string[], warnings: string[]): Report {
    const hits = graph.impact(changes.map((c) => c.id));
    const gone = new Set(changes.filter((c) => c.kind === 'removed').map((c) => c.id));
    const tests = hits.filter((h) => graph.nodes.get(h.id)!.kind === 'test' && !gone.has(h.id)).map((h) => h.id);
    const watched = graph.watched();
    const quiet = new Set(['test', 'type', 'file']);
    return {
      title, changes, hits, tests, untraced, unread, warnings,
      nodes: Object.fromEntries(hits.map((h) => [h.id, graph.nodes.get(h.id)!])),
      totalTests: [...graph.nodes.values()].filter((n) => n.kind === 'test' && !gone.has(n.id)).length,
      unwatched: changes.filter((c) => c.kind !== 'removed' && !quiet.has(c.node.kind) && !watched.has(c.id)).map((c) => c.id),
      commands: commandsFor(this.root, tests.map((id) => graph.nodes.get(id)!))
    };
  }
}
