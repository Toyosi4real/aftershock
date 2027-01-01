import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { describeLines, narrow } from './faultlines.ts';
import type { Project } from './project.ts';
import { describe, label, many } from './text.ts';
import type { Report } from './types.ts';

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/** The same answers as the command line, for coding agents. */
export function createMcp(project: Project): McpServer {
  const server = new McpServer({ name: 'aftershock', version: '0.1.0' });
  const answer = async (make: () => Promise<string>): Promise<{ content: { type: 'text'; text: string }[]; isError?: boolean }> => {
    try {
      return { content: [{ type: 'text', text: await make() }] };
    } catch (error) {
      return { content: [{ type: 'text', text: (error as Error).message }], isError: true };
    }
  };

  const limit = z.number().int().min(1).max(1000).default(25).describe('How many entries each list shows');
  // An agent may have been started in another folder than the top of the project, where the commands work.
  const tell = (r: Report, limit: number): string => describe(r, limit, '. Raise the limit to see them', path.resolve('.') === project.root ? '' : project.root);

  server.registerTool('check_changes', {
    title: 'Check my changes',
    description: 'After editing code, lists everything the uncommitted changes could break, changed code no test reaches, and the exact commands for the tests that matter. Reads TypeScript, JavaScript, Python and Go.',
    inputSchema: { base: z.string().default('HEAD').describe('Commit or branch to compare the working folder with. "main..." means the point where this branch left main'), limit },
    annotations: readOnly
  }, ({ base, limit }) => answer(async () => tell(await project.compare(base), limit)));

  server.registerTool('what_if', {
    title: 'What if this changed',
    description: 'Before editing a function, method, class, type or constant, lists what depends on it, directly and indirectly, and which tests cover it. Give a file to ask about everything in it, or several names to ask about one edit that touches them all.',
    inputSchema: { name: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(50)]).describe('A name such as "Store.update", a full id such as "src/store.ts#Store.update", a file such as "src/store.ts", or a list of them'), limit },
    annotations: readOnly
  }, ({ name, limit }) => answer(async () => tell(await project.whatIf([...new Set((await Promise.all([name].flat().map((n) => pickAll(project, n)))).flat())]), limit)));

  server.registerTool('fault_lines', {
    title: 'Where to be careful',
    description: 'Before editing, ranks the code that is most dangerous to change: a lot depends on it, no test or only a distant one reaches it, and it changes often. Give a file or folder to ask what to be careful around there. Every entry shows the three parts of its score and explains itself in a sentence. A rule of thumb, not a forecast of bugs.',
    inputSchema: { path: z.string().optional().describe('A file, a folder or part of a name, such as "src/store.ts". Leave out for the whole project'), limit: z.number().int().min(1).max(100).default(10) },
    annotations: readOnly
  }, ({ path, limit }) => answer(async () => describeLines(narrow(await project.faultLines(), project.root, path ? [path] : [], limit))));

  server.registerTool('find_code', {
    title: 'Find code by name',
    description: 'Finds functions, methods, classes, types, constants and tests by part of their name, with file and line.',
    inputSchema: { query: z.string().min(1), limit: z.number().int().min(1).max(50).default(15) },
    annotations: readOnly
  }, ({ query, limit }) => answer(async () => {
    const found = (await project.graph()).search(query, limit);
    return found.length ? found.map((n) => `${n.kind.padEnd(9)}${n.id}  line ${n.start}`).join('\n') : `Nothing is called "${query}"`;
  }));
  return server;
}

export async function serveMcp(project: Project): Promise<void> {
  await createMcp(project).connect(new StdioServerTransport());
}

/** Turn what someone typed into ids: everything in a file when it is the path of one, typed from the top of the project or from `folder` inside it. */
export async function pickAll(project: Project, name: string, folder = ''): Promise<string[]> {
  const graph = await project.graph();
  if (graph.nodes.has(name)) return [name];
  const typed = path.isAbsolute(name) ? path.relative(project.root, name) : name;
  for (const file of new Set([typed, path.join(folder, typed)].map((f) => path.normalize(f).split(path.sep).join('/')))) {
    const inside = [...graph.nodes.values()].filter((n) => n.file === file).map((n) => n.id);
    if (inside.length) return inside;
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
