/**
 * How often does Aftershock pick the right tests?
 *
 * Breaks one function at a time so that it fails as soon as it is called, runs every test, and compares the tests
 * that failed with the tests Aftershock had picked. Works on copies, never on the project itself.
 *
 *   node experiment/break.ts <project> <typescript|python|go> [functions] [workers]
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import ts from 'typescript';
import { Project } from '../src/project.ts';
import type { Node } from '../src/types.ts';

const run = promisify(execFile);
const [folder, language, count = '40', workers = '4'] = process.argv.slice(2);
if (!folder || !language) throw new Error('Usage: node experiment/break.ts <project> <typescript|python|go> [functions] [workers]');
const root = path.resolve(folder);
const extension = { typescript: /\.[cm]?[jt]sx?$/, python: /\.py$/, go: /\.go$/ }[language]!;

/** Put a failure at the start of the function's body, or return nothing if its shape is not supported. */
function sabotage(text: string, node: Node): string | undefined {
  if (language === 'typescript') {
    const source = ts.createSourceFile(node.file, text, ts.ScriptTarget.Latest, true);
    let at: number | undefined;
    let end = 0;
    const visit = (n: ts.Node): void => {
      const line = source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1;
      const name = (n as { name?: ts.Node }).name?.getText(source) ?? (ts.isConstructorDeclaration(n) ? 'constructor' : '');
      if (at === undefined && line === node.start && name === node.name.slice(node.name.lastIndexOf('.') + 1)) {
        const f = (ts.isVariableDeclaration(n) || ts.isPropertyDeclaration(n)) ? n.initializer : n;
        const body = f && (f as ts.FunctionLikeDeclaration).body;
        if (body) { at = ts.isBlock(body) ? body.getStart(source) + 1 : -body.getStart(source); end = body.end; }
      }
      ts.forEachChild(n, visit);
    };
    visit(source);
    if (at === undefined) return undefined;
    const fail = "throw new Error('broken on purpose');";
    return at > 0 ? `${text.slice(0, at)} ${fail} ${text.slice(at)}` : `${text.slice(0, -at)}((() => { ${fail} })(), (${text.slice(-at, end)}))${text.slice(end)}`;
  }
  const lines = text.split('\n');
  for (let i = node.start - 1; i < node.end; i++) {
    if (language === 'python' && /:\s*(#.*)?$/.test(lines[i]!) && !/^\s*@/.test(lines[i]!)) {
      const indent = lines.slice(i + 1).find((l) => l.trim())!.match(/^\s*/)![0];
      lines.splice(i + 1, 0, `${indent}raise RuntimeError("broken on purpose")`);
      return lines.join('\n');
    }
    if (language === 'go' && /\{\s*$/.test(lines[i]!)) {
      lines[i] += ' if true { panic("broken on purpose") }';
      return lines.join('\n');
    }
  }
  return undefined;
}

/** What a test run printed. A run that hangs is stopped together with every process it started. */
const printed = (args: string[], cwd: string, limit: number): Promise<string> => new Promise((resolve) => {
  const child = spawn(process.execPath, args, { cwd, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  let text = '';
  child.stdout.on('data', (d: Buffer) => { text += d.toString(); });
  const stop = (): void => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ } };
  const timer = setTimeout(stop, limit);
  child.on('close', () => { clearTimeout(timer); stop(); resolve(text); });
});

/** Every test in the project with the names Aftershock gives them, and whether it failed. */
async function failures(copy: string, tests: Node[]): Promise<Set<string> | undefined> {
  const options = { maxBuffer: 1 << 28, timeout: 90_000, killSignal: 'SIGKILL' as const };
  const output = async (command: string, args: string[], cwd: string): Promise<string> => {
    try { return (await run(command, args, { ...options, cwd })).stdout; } catch (e) { return String((e as { stdout?: string }).stdout ?? ''); }
  };
  const failed = new Set<string>();
  const files = [...new Set(tests.map((t) => t.file))];
  if (language === 'go') {
    for (const dir of new Set(files.map((f) => path.dirname(f)))) {
      const binary = path.join(copy, dir, 'all.test');
      await output('go', ['test', '-c', '-o', binary, '.'], path.join(copy, dir));
      if (!await fs.access(binary).then(() => true, () => false)) return undefined; // did not compile
      // One process per test, because a panic would take the others down with it.
      for (const t of tests.filter((x) => path.dirname(x.file) === dir)) {
        await run(binary, ['-test.run', `^${t.name}$`, '-test.timeout', '20s'], { ...options, cwd: path.join(copy, dir) }).catch(() => failed.add(t.id));
      }
      await fs.rm(binary);
    }
    return failed;
  }
  for (const file of files) {
    const own = tests.filter((t) => t.file === file);
    if (language === 'python') {
      const cwd = path.join(copy, path.dirname(path.dirname(file)));
      const venv = path.join(cwd, '.venv/bin/python');
      const text = await output(venv, ['-m', 'pytest', '-q', '-rA', '-p', 'no:cacheprovider', path.relative(cwd, path.join(copy, file))], cwd);
      const passed = new Set([...text.matchAll(/^PASSED \S+?::(\S+)/gm)].map((m) => m[1]!.replace('::', '.').replace(/\[.*/, '')));
      for (const t of own) if (!passed.has(t.name)) failed.add(t.id);
    } else {
      const args = ['--test', '--test-reporter=tap', '--test-timeout=25000', '--test-force-exit'];
      const names = (text: string, word: string): Set<string> =>
        new Set([...text.matchAll(new RegExp(`^\\s*${word} \\d+ - (.*?)(?: # SKIP.*)?$`, 'gm'))].map((m) => m[1]!.replaceAll('\\#', '#')));
      const text = await printed([...args, file], copy, 60_000);
      const [passed, broken] = [names(text, 'ok'), names(text, 'not ok')];
      // One hanging test keeps the rest of its file from running, so those get a run of their own, a few at a time.
      const left = own.filter((t) => !passed.has(t.name) && !broken.has(t.name));
      for (const t of own) if (broken.has(t.name)) failed.add(t.id);
      await Promise.all(Array.from({ length: 4 }, async () => {
        for (let t = left.shift(); t; t = left.shift()) {
          const only = `^${t.name.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')}$`;
          if (!names(await printed([...args, `--test-name-pattern=${only}`, file], copy, 30_000), 'ok').has(t.name)) failed.add(t.id);
        }
      }));
    }
  }
  return failed;
}

const project = new Project(root);
const { nodes } = await project.facts();
const tests = nodes.filter((n) => n.kind === 'test' && extension.test(n.file));
const testFiles = new Set(tests.map((t) => t.file));
const able = nodes.filter((n) => (n.kind === 'function' || n.kind === 'method') && extension.test(n.file) && !testFiles.has(n.file) && !n.file.startsWith('experiment/'));
const step = Math.max(1, able.length / Number(count));
const chosen = Array.from({ length: Math.min(able.length, Number(count)) }, (_, i) => able[Math.floor(i * step)]!);

const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aftershock-break-')));
const results: { id: string; failed: number; picked: number; missed: string[] }[] = [];
let skipped = 0;
let harmless = 0;
try {
  const copies = await Promise.all(Array.from({ length: Number(workers) }, async (_, i) => {
    const copy = path.join(temp, String(i));
    await run('cp', process.platform === 'darwin' ? ['-Rc', root, copy] : ['-R', root, copy]);
    return copy;
  }));
  const flaky = await failures(copies[0]!, tests);
  if (!flaky) throw new Error('The tests do not build before anything is broken');
  const usable = tests.filter((t) => !flaky.has(t.id));
  if (flaky.size) console.log(`Left out ${flaky.size} tests that already fail in a copy: ${[...flaky].join('; ')}`);
  const queue = [...chosen];
  await Promise.all(copies.map(async (copy) => {
    for (let node = queue.shift(); node; node = queue.shift()) {
      const file = path.join(copy, node.file);
      const text = await fs.readFile(file, 'utf8');
      const broken = sabotage(text, node);
      if (!broken) { skipped++; continue; }
      await fs.writeFile(file, broken);
      const failed = await failures(copy, usable);
      await fs.writeFile(file, text);
      if (!failed) { skipped++; continue; }
      const picked = new Set((await project.whatIf([node.id])).tests);
      if (failed.size === 0) { harmless++; continue; }
      results.push({ id: node.id, failed: failed.size, picked: usable.filter((t) => picked.has(t.id)).length, missed: [...failed].filter((id) => !picked.has(id)) });
    }
  }));
  const sum = (f: (r: typeof results[number]) => number): number => results.reduce((n, r) => n + f(r), 0);
  const [failed, missed, picked] = [sum((r) => r.failed), sum((r) => r.missed.length), sum((r) => r.picked)];
  console.log(JSON.stringify({
    project: path.basename(root), language, tests: usable.length, broken: results.length, noTestFailed: harmless, skipped,
    failures: failed, predicted: failed - missed, missed, picked, wouldRunWithout: usable.length * results.length
  }));
  for (const r of results.filter((x) => x.missed.length)) console.log(`missed after breaking ${r.id}: ${r.missed.join('; ')}`);
} finally {
  await fs.rm(temp, { recursive: true, force: true });
}
