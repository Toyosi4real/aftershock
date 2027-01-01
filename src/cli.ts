#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { describeLines, narrow } from './faultlines.ts';
import { findRoot } from './git.ts';
import { pickAll } from './pick.ts';
import { Project } from './project.ts';
import { describe, many } from './text.ts';

const HELP = `aftershock [command]

  check              What your uncommitted changes could break, and the tests to run (default)
  what-if <name>...  What could break if these functions, classes, types, constants, or whole files or folders changed
  fault-lines [path] Where the code is most dangerous to change, ranked, before anyone changes it
  open               Show the map in your browser
  mcp                Answer coding agents over stdio

Options
  --repo <folder>    The project to read (default: this folder)
  --base <ref>       Compare with a commit or branch (default: HEAD). "main..." means where this branch left main
  --json             Print the full report as JSON
  --strict           Exit with 1 if changed code has no test, or could not be read
  --limit <number>   How many entries to list (default: 15 fault lines, or 25 in each list of a report)
  --port <number>    Port for "open" (default: 4242)
  --version          Print the version
  --help             Print this`;

const EXAMPLES: Record<string, string> = { '--repo': '--repo ~/code/my-project', '--base': '--base main', '--port': '--port 4300', '--limit': '--limit 5' };

/** Options that only mean something to some commands. */
const ONLY: Record<string, string[]> = { base: ['check'], strict: ['check', 'what-if'], json: ['check', 'what-if', 'fault-lines'], limit: ['check', 'what-if', 'fault-lines'], port: ['open'] };

function readArgs() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: { repo: { type: 'string', default: '.' }, base: { type: 'string' }, port: { type: 'string' }, limit: { type: 'string' }, json: { type: 'boolean' }, strict: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' } }
    });
  } catch (error) {
    // Node's own words here are about how to escape a dash, which is rarely the problem.
    const { code, message } = error as NodeJS.ErrnoException;
    const option = /'(-[^' ]*)/.exec(message)?.[1];
    if (code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' && option) throw new Error(`Unknown option "${option}". Try --help`);
    if (code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' && option) throw new Error(/argument missing/.test(message) ? `${option} needs a value, for example: ${EXAMPLES[option] ?? `${option} <value>`}` : `${option} does not take a value`);
    throw error;
  }
}

async function main(): Promise<void> {
  const { values, positionals } = readArgs();
  const [command = 'check', ...names] = positionals;
  const name = names[0];
  if (values.help || command === 'help') return console.log(HELP);
  if (values.version) return console.log((JSON.parse(await fs.readFile(path.join(import.meta.dirname, '../package.json'), 'utf8')) as { version: string }).version);
  if (!['check', 'what-if', 'fault-lines', 'open', 'mcp'].includes(command)) throw new Error(`Unknown command "${command}". Try --help`);
  // A branch typed after "check" would otherwise be ignored, and the answer would be about the wrong changes.
  if (command !== 'what-if' && command !== 'fault-lines' && name !== undefined) throw new Error(`"${command}" does not take "${name}".${command === 'check' ? ` To compare with a commit or branch, use --base ${name}` : ' Try --help'}`);
  if (command === 'what-if' && !name) throw new Error('Say what would change, for example: aftershock what-if Store.update');
  // An option that does nothing here was meant to do something, so the answer would not be the one that was asked for.
  for (const [option, commands] of Object.entries(ONLY)) {
    if (values[option as keyof typeof values] !== undefined && !commands.includes(command)) throw new Error(`--${option} does nothing with "${command}". It is for ${commands.map((c) => `"${c}"`).join(', ')}`);
  }
  const port = Number(values.port ?? 4242);
  if (command === 'open' && !(Number.isInteger(port) && port >= 1 && port <= 65535)) throw new Error(`--port must be a number from 1 to 65535, not "${values.port}"`);
  // Fault lines are a ranking to read from the top. A report's lists are cut later, so more of each fits.
  const limit = Number(values.limit ?? (command === 'fault-lines' ? 15 : 25));
  if (values.limit !== undefined && !(Number.isInteger(limit) && limit >= 1)) throw new Error(`--limit must be a whole number from 1 up, not "${values.limit}"`);
  const project = new Project(await findRoot(values.repo));
  // Loaded only when they are asked for, because they take longer to load than most answers take to work out.
  if (command === 'mcp') return (await import('./mcp.ts')).serveMcp(project);
  if (command === 'open') {
    const server = (await import('./server.ts')).createServer(project);
    server.on('error', (e: NodeJS.ErrnoException) => { console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. Choose another with --port` : e.message); process.exit(2); });
    server.listen(port, '127.0.0.1', () => console.log(`Aftershock is reading ${project.root}\nOpen http://localhost:${port}`));
    return;
  }
  // A path may be typed from the folder the command runs in, or from the top of the project.
  const here = path.relative(project.root, await fs.realpath(values.repo));
  if (command === 'fault-lines') {
    const lines = narrow(await project.faultLines(), project.root, names.flatMap((n) => [n, path.posix.join(here.split(path.sep).join('/'), n)]), limit);
    if (lines.matched === 0 && lines.total > 0) throw new Error(`No code was read from "${names.join('", "')}". Give a file, a folder or part of a name`);
    return console.log(values.json ? JSON.stringify(lines, null, 2) : describeLines(lines));
  }
  const report = command === 'check' ? await project.compare(values.base ?? 'HEAD') : await project.whatIf([...new Set((await Promise.all(names.map((n) => pickAll(project, n, here)))).flat())]);
  console.log(values.json ? JSON.stringify(report, null, 2) : describe(report, limit, '. Raise --limit to see them', await fs.realpath('.') === project.root ? '' : project.root));
  if (!values.strict) return;
  // Code that could not be read may have no test either, so a check that promises one must not let it through.
  if (report.unread.length > 0) console.error(`--strict failed: ${many(report.unread.length, 'changed code file')} could not be read, such as ${report.unread[0]}, so nobody can say whether a test reaches it`);
  if (report.unwatched.length > 0 || report.unread.length > 0) process.exitCode = 1;
}

main().catch((error: Error) => { console.error(error.message); process.exitCode = 2; });
