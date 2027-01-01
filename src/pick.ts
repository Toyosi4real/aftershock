import path from 'node:path';
import type { Project } from './project.ts';
import { label, many } from './text.ts';

/** Turn what someone typed into ids: everything in a file or folder when it is the path of one, typed from the top of the project or from `folder` inside it. */
export async function pickAll(project: Project, name: string, folder = ''): Promise<string[]> {
  const graph = await project.graph();
  if (graph.nodes.has(name)) return [name];
  const typed = path.isAbsolute(name) ? path.relative(project.root, name) : name;
  for (const file of new Set([typed, path.join(folder, typed)].map((f) => path.normalize(f).split(path.sep).join('/')))) {
    const inside = [...graph.nodes.values()].filter((n) => n.file === file).map((n) => n.id);
    if (inside.length) return inside;
  }
  // A folder comes after names, since one called "store" often holds the code called `store`.
  const folders = new Set([typed, path.join(folder, typed)].map((f) => path.normalize(f).split(path.sep).join('/').replace(/\/$/, '')));
  if (name.includes('/') || ![...graph.nodes.values()].some((n) => n.name === name)) for (const at of folders) {
    const below = [...graph.nodes.values()].filter((n) => n.file.startsWith(`${at}/`)).map((n) => n.id);
    if (below.length) return below;
  }
  return [await pick(project, name)];
}

/** Turn what someone typed into one id, or explain which ones it could be. */
export async function pick(project: Project, name: string): Promise<string> {
  const graph = await project.graph();
  if (graph.nodes.has(name)) return name;
  const found = graph.search(name, 50);
  const last = (s: string): string => s.slice(s.lastIndexOf('.') + 1).replace(/^#/, '');
  const exact = found.filter((n) => n.name === name);
  const close = exact.length ? exact : found.filter((n) => last(n.name) === name);
  if (close.length === 1) return close[0]!.id;
  // A test is often named after the code it tests. Asked what would break, the code is what is meant.
  const code = close.filter((n) => n.kind !== 'test');
  if (code.length === 1) return code[0]!.id;
  if (close.length > 1) throw new Error(`"${name}" could be ${many(close.length, 'thing')}. Use one of these ids:\n${close.map((n) => `  ${n.id}`).join('\n')}`);
  throw new Error(`Nothing is called "${name}"${found.length ? `. Close names:\n${found.slice(0, 8).map((n) => `  ${label(n)}  ${n.id}`).join('\n')}` : ''}`);
}
