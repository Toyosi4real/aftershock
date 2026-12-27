#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { findRoot } from './git.ts';
import { pick, serveMcp } from './mcp.ts';
import { Project } from './project.ts';
import { createServer } from './server.ts';
import { describe } from './text.ts';

const HELP = `aftershock [command]

  check              What your uncommitted changes could break, and the tests to run (default)
  what-if <name>...  What could break if these functions, classes, types or constants changed
  open               Show the map in your browser
  mcp                Answer coding agents over stdio

Options
  --repo <folder>    The project to read (default: this folder)
  --base <ref>       Compare with a commit or branch (default: HEAD)
  --json             Print the full report as JSON
  --strict           Exit with 1 if changed code has no test
  --port <number>    Port for "open" (default: 4242)`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { repo: { type: 'string', default: '.' }, base: { type: 'string', default: 'HEAD' }, port: { type: 'string', default: '4242' }, json: { type: 'boolean' }, strict: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }
  });
  const [command = 'check', ...names] = positionals;
  const name = names[0];
  if (values.help) return console.log(HELP);
  if (!['check', 'what-if', 'open', 'mcp'].includes(command)) throw new Error(`Unknown command "${command}". Try --help`);
  // A branch typed after "check" would otherwise be ignored, and the answer would be about the wrong changes.
  if (command !== 'what-if' && name !== undefined) throw new Error(`"${command}" does not take "${name}".${command === 'check' ? ` To compare with a commit or branch, use --base ${name}` : ' Try --help'}`);
  if (command === 'what-if' && !name) throw new Error('Say what would change, for example: aftershock what-if Store.update');
  const port = Number(values.port);
  if (command === 'open' && !(Number.isInteger(port) && port >= 1 && port <= 65535)) throw new Error(`--port must be a number from 1 to 65535, not "${values.port}"`);
  const project = new Project(await findRoot(values.repo));
  if (command === 'mcp') return serveMcp(project);
  if (command === 'open') {
    const server = createServer(project);
    server.on('error', (e: NodeJS.ErrnoException) => { console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. Choose another with --port` : e.message); process.exit(2); });
    server.listen(port, '127.0.0.1', () => console.log(`Aftershock is reading ${project.root}\nOpen http://localhost:${port}`));
    return;
  }
  const report = command === 'check' ? await project.compare(values.base) : await project.whatIf([...new Set(await Promise.all(names.map((n) => pick(project, n))))]);
  console.log(values.json ? JSON.stringify(report, null, 2) : describe(report));
  if (values.strict && report.unwatched.length > 0) process.exitCode = 1;
}

main().catch((error: Error) => { console.error(error.message); process.exitCode = 2; });
