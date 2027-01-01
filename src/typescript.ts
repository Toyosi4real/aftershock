import { createHash } from 'node:crypto';
import path from 'node:path';
import ts from 'typescript';
import type { Edge, Facts, Kind, Mention, Node } from './types.ts';

/** Mocha and Jasmine have other names for the same calls. The ones with an x or an f in front skip a test or run only that one. */
const TEST_CALLS = new Set(['test', 'it', 'specify', 'fit', 'xit', 'xtest', 'xspecify']);
const GROUP_CALLS = new Set(['describe', 'suite', 'context', 'fdescribe', 'xdescribe', 'xcontext']);
/** Parts of a test library that are called through `test` but are not tests of their own. */
const NOT_TESTS = /^(before|after|beforeEach|afterEach|beforeAll|afterAll|use|extend|step|mock|info|setTimeout|configure|expect)$/;
const TEST_FILE = /(\.|-|_)(test|spec)\.[cm]?[jt]sx?$|(^|\/)(__tests__|tests?)\//;
/** Methods that turning a value into text, JSON or a list calls without naming them. */
const IMPLICIT = /^(toString|toJSON|valueOf|then|\[Symbol\.\w+\])$/;

const OPTIONS: ts.CompilerOptions = {
  allowJs: true, noEmit: true, skipLibCheck: true, allowImportingTsExtensions: true, resolveJsonModule: true,
  target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve, types: []
};

/** What was parsed last time, by file. The language's own library is most of it, and never changes while this runs. */
let parsed = new Map<string, { text: string; source: ts.SourceFile }>();

/** Reads files the way the compiler does, but parses again only those whose text has changed since the last time. */
function keeping(host: ts.CompilerHost): ts.CompilerHost {
  const before = parsed;
  const library = path.dirname(ts.getDefaultLibFilePath(OPTIONS));
  parsed = new Map([...before].filter(([name]) => path.dirname(name) === library));
  return {
    ...host,
    getSourceFile(name, settings, onError) {
      const old = before.get(name);
      const text = old && path.dirname(name) === library ? old.text : host.readFile(name);
      if (text === undefined) return host.getSourceFile(name, settings, onError);
      const source = old?.text === text ? old.source : ts.createSourceFile(name, text, settings, true);
      parsed.set(name, { text, source });
      return source;
    }
  };
}

/** Read functions, classes, tests and what each one uses, with names resolved by the TypeScript checker. */
export function readTypeScript(root: string, files: string[]): Facts {
  const host = keeping(ts.createCompilerHost(OPTIONS));
  const resolve = resolver(root, files, host);
  const means = new Map<string, string | undefined>();
  host.resolveModuleNameLiterals = (names, from, ...rest) => {
    const found = resolve(names, from, ...rest);
    names.forEach((n, i) => means.set(`${from}\0${n.text}`, found[i]!.resolvedModule?.resolvedFileName));
    return found;
  };
  const program = ts.createProgram(files.map((f) => path.join(root, f)), OPTIONS, host);
  const checker = program.getTypeChecker();

  const nodes: Node[] = [];
  const mentions: Mention[] = [];
  const defaults: Record<string, string> = {};
  const edges = new Map<string, Edge>();
  const owners = new Map<ts.Node, string>();
  const used = new Map<string, number>();
  const handed: { from: string; file: string; line: number }[] = [];
  const link = (from: string, to: string, line: number, sure: boolean): void => {
    if (from === to) return;
    const key = `${from}\n${to}`;
    const old = edges.get(key);
    if (!old || (sure && !old.sure)) edges.set(key, { from, to, line, sure });
  };

  const sources = files.flatMap((file) => {
    const source = program.getSourceFile(path.join(root, file));
    return source ? [{ file, source }] : [];
  });

  // First pass: name everything, so that uses can point forwards and across files.
  for (const { file, source } of sources) {
    const lineOf = (pos: number): number => source.getLineAndCharacterOfPosition(pos).line + 1;
    const add = (node: ts.Node, name: string, kind: Kind): string => {
      const count = (used.get(`${file}#${name}`) ?? 0) + 1;
      used.set(`${file}#${name}`, count);
      const id = count === 1 ? `${file}#${name}` : `${file}#${name}~${count}`;
      owners.set(node, id);
      nodes.push({ id, file, name, kind, start: lineOf(node.getStart(source)), end: lineOf(node.end), hash: '' });
      return id;
    };
    add(source, '(file)', 'file');
    const isTestFile = TEST_FILE.test(file);
    /** Overload signatures are part of the function that follows them, not code of their own. */
    const waiting = new Map<string, ts.Node[]>();
    const addCallable = (node: ts.Node & { body?: ts.Node }, name: string, kind: Kind): void => {
      const overload = ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node);
      if (overload && !node.body) { waiting.set(name, [...(waiting.get(name) ?? []), node]); return; }
      const id = add(node, name, kind);
      const signatures = (overload && waiting.get(name)) || [];
      waiting.delete(name);
      for (const s of signatures) owners.set(s, id);
      if (signatures[0]) nodes.at(-1)!.start = lineOf(signatures[0].getStart(source));
    };

    const inClass = (owner: ts.ClassLikeDeclaration | ts.InterfaceDeclaration, prefix: string): void => {
      for (const member of owner.members) {
        const name = ts.isConstructorDeclaration(member) ? 'constructor' : member.name?.getText(source);
        if (!name) continue;
        const callable = ts.isMethodDeclaration(member) || ts.isConstructorDeclaration(member) || ts.isAccessor(member) || ts.isMethodSignature(member)
          || (ts.isPropertyDeclaration(member) && member.initializer !== undefined && (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer)))
          || (ts.isPropertySignature(member) && member.type !== undefined && ts.isFunctionTypeNode(member.type));
        if (callable) addCallable(member, `${prefix}.${name}`, 'method');
      }
    };
    const visit = (node: ts.Node, group: string): void => {
      if (ts.isFunctionDeclaration(node)) { addCallable(node, node.name?.text ?? 'default', 'function'); return; }
      if (ts.isClassDeclaration(node)) { const name = node.name?.text ?? 'default'; add(node, name, 'class'); inClass(node, name); return; }
      if (ts.isInterfaceDeclaration(node)) { add(node, node.name.text, 'type'); inClass(node, node.name.text); return; }
      if (ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node)) { add(node, node.name.text, 'type'); return; }
      if (ts.isExportAssignment(node)) { add(node, 'default', 'value'); return; }
      if (ts.isVariableStatement(node) && node.parent === source) {
        for (const d of node.declarationList.declarations) {
          // `const a = require('./a')` is an import. Whatever uses `a` depends on that file's code, not on this line.
          if (required(d.initializer)) continue;
          const isFunction = d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer));
          add(d, d.name.getText(source).replace(/\s+/g, ' '), isFunction ? 'function' : 'value');
        }
        return;
      }
      const handedOut = node.parent === source ? exported(node) : undefined;
      if (handedOut) {
        const name = handedOut.left.getText(source).replace(/^(module\.)?exports\.(?!$)/, '');
        add(handedOut, name === 'module.exports' ? handedOut.right.name?.text ?? name : name, ts.isClassExpression(handedOut.right) ? 'class' : 'function');
        return;
      }
      if (ts.isCallExpression(node) && isTestFile) {
        const kind = testCall(node.expression);
        const title = titleOf(node, source);
        const bare = node.arguments[0] !== undefined && ts.isFunctionLike(node.arguments[0]);
        if (kind === 'test' && (title !== undefined || bare)) { add(node, group + (title ?? 'unnamed test'), 'test'); return; }
        if (kind === 'group' && title !== undefined) { ts.forEachChild(node, (c) => visit(c, `${group}${title} > `)); return; }
      }
      if (ts.isBinaryExpression(node)) for (const c of operands(node)) visit(c, group);
      else ts.forEachChild(node, (c) => visit(c, group));
    };
    ts.forEachChild(source, (c) => visit(c, ''));
    // Signatures with no body after them, as in `declare function`, stand for themselves.
    for (const [name, signatures] of waiting) for (const s of signatures) add(s, name, ts.isFunctionDeclaration(s) ? 'function' : 'method');
  }

  const ownerOf = (node: ts.Node | undefined): string | undefined => {
    for (let n = node; n; n = n.parent) { const id = owners.get(n); if (id) return id; }
    return undefined;
  };
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const byFile = Map.groupBy(nodes, (n) => n.file);

  // Second pass: hash each node's own code and record what it uses.
  for (const { file, source } of sources) {
    const fileId = owners.get(source)!;
    const lineOf = (pos: number): number => source.getLineAndCharacterOfPosition(pos).line + 1;
    const imports = new Map<string, string>();
    const own = new Map<string, string[]>();
    const declared = byFile.get(file)!;
    for (const n of declared) { own.set(n.id, []); if (n.kind === 'test') link(n.id, fileId, n.start, true); }

    const target = (specifier: ts.Expression | undefined): ts.SourceFile | undefined => {
      if (!specifier || !ts.isStringLiteralLike(specifier)) return undefined;
      // A file that exports nothing, such as a polyfill, has no symbol to ask the checker for, yet importing it runs it.
      const meant = means.get(`${source.fileName}\0${specifier.text}`);
      return meant === undefined ? undefined : program.getSourceFile(meant);
    };
    const module = checker.getSymbolAtLocation(source);
    const main = module && checker.tryGetMemberInModuleExports(ts.InternalSymbolName.Default, module);
    const mainId = main && ownerOf((main.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(main) : main).declarations?.[0]);
    if (mainId) defaults[file] = mainId;
    const use = (symbol: ts.Symbol | undefined, from: string, line: number): void => {
      if (!symbol) return;
      const real = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      for (const d of real.declarations ?? []) {
        if (ts.isSourceFile(d)) continue;
        const to = ownerOf(d);
        if (to) link(from, to, line, true);
        // `module.exports = { rate }` hands on the function itself, so its users depend on that too.
        const inner = ts.isShorthandPropertyAssignment(d) ? checker.getShorthandAssignmentValueSymbol(d) : undefined;
        if (inner && inner !== real && inner !== symbol) use(inner, from, line);
      }
    };

    // A value worked out while the file loads can stop everything that loads it.
    for (const s of source.statements) if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) {
      const id = owners.get(d);
      if (id && d.initializer && callsNow(d.initializer)) link(fileId, id, lineOf(d.getStart(source)), false);
    }

    let taken: ts.Node | undefined;
    const walk = (node: ts.Node, outer: string): void => {
      if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return;
      if (ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)) {
        const imported = target(node.moduleSpecifier);
        const to = imported && owners.get(imported);
        // `import type` is gone before the code runs, so it never loads the file.
        const loads = !(ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly);
        if (to && loads) link(fileId, to, lineOf(node.getStart(source)), true);
        const from = node.moduleSpecifier!.getText(source).slice(1, -1);
        if (ts.isImportDeclaration(node)) {
          const clause = node.importClause;
          if (clause?.name) imports.set(clause.name.text, `${from}#default`);
          const named = clause?.namedBindings;
          if (named && ts.isNamespaceImport(named)) imports.set(named.name.text, `${from}#*`);
          if (named && ts.isNamedImports(named)) for (const e of named.elements) imports.set(e.name.text, `${from}#${(e.propertyName ?? e.name).text}`);
          // An import that names nothing is there for what the file does when it loads, so it is code of this file.
          if (!clause) own.get(fileId)!.push('import', from);
        } else own.get(fileId)!.push(node.getText(source));
        return;
      }
      const owner = owners.get(node) ?? outer;
      if (ts.isVariableDeclaration(node) && node.parent.parent.parent === source && required(node.initializer)) taken = node;
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || required(node) === node.arguments[0])) {
        const imported = target(node.arguments[0]);
        const to = imported && owners.get(imported);
        if (to) link(owner, to, lineOf(node.getStart(source)), true);
        // `lazy(() => import('./Page'))` hands the whole file to a library, which calls what it exports as its default.
        if (to && node.expression.kind === ts.SyntaxKind.ImportKeyword && !ts.isAwaitExpression(node.parent) && !ts.isPropertyAccessExpression(node.parent)) handed.push({ from: owner, file: byId.get(to)!.file, line: lineOf(node.getStart(source)) });
      }
      if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
        const text = node.text;
        const line = lineOf(node.getStart(source));
        own.get(owner)!.push(imports.get(text) ?? '', text);
        // In JavaScript, `globalThis.x = 1` counts as a declaration of `globalThis`, but naming it elsewhere does not use that file.
        if (text === 'globalThis') return;
        // `const { rate } = require('./rates')` only brings a name in, as an import does. The code that goes on to say `rate` is what uses it.
        if (taken && node.pos >= taken.pos && node.end <= taken.end) return;
        // Listing a function among the exports does not run it. Whoever imports it is followed to the function itself.
        if (ts.isExportSpecifier(node.parent) || (ts.isShorthandPropertyAssignment(node.parent) && shares(node.parent.parent))) return;
        if (ts.isShorthandPropertyAssignment(node.parent)) use(checker.getShorthandAssignmentValueSymbol(node.parent), owner, line);
        use(checker.getSymbolAtLocation(node), owner, line);
        // `const { save } = store` and `const { save } = await import('./store.ts')` use what they take out, though the name is a new one here.
        const part = node.parent;
        if (ts.isBindingElement(part) && part.name === node && !part.propertyName && !part.dotDotDotToken && ts.isObjectBindingPattern(part.parent)) use(checker.getTypeAtLocation(part.parent).getProperty(text), owner, line);
        return;
      }
      if (ts.isStringLiteralLike(node) && /^[^\s]{1,200}[\w-]\.(py|go|html|[cm]?[jt]sx?)$|^\.\.?\/[\w./-]{1,200}$/.test(node.text)) mentions.push({ from: owner, text: node.text, line: lineOf(node.getStart(source)) });
      if (ts.isStringLiteralLike(node) && ts.isElementAccessExpression(node.parent) && node.parent.argumentExpression === node) use(checker.getSymbolAtLocation(node), owner, lineOf(node.getStart(source)));
      if (ts.isBinaryExpression(node)) { for (const c of operands(node)) walk(c, owner); return; }
      const children = node.getChildren(source);
      // The quotes around text are layout: 'a' and "a" say the same thing.
      if (ts.isStringLiteral(node)) own.get(owner)!.push(JSON.stringify(node.text));
      // Line breaks between the parts of a page are layout as well. What is left is the text a reader sees.
      else if (ts.isJsxText(node)) { const shown = pageText(node.text); if (shown) own.get(owner)!.push(shown); }
      else if (children.length === 0 && node.kind !== ts.SyntaxKind.SemicolonToken) own.get(owner)!.push(node.getText(source));
      // So is a comma after the last item of a list.
      const trailing = node.kind === ts.SyntaxKind.SyntaxList && children.at(-1)?.kind === ts.SyntaxKind.CommaToken && children.at(-2)?.kind !== ts.SyntaxKind.OmittedExpression;
      // And so are the brackets around the one plain parameter of an arrow function: `(x) => x` is `x => x`.
      const bare = ts.isArrowFunction(node) && !node.type && !node.typeParameters && node.parameters.length === 1 && lone(node.parameters[0]!);
      const wrapped = ts.isParenthesizedExpression(node) && optional(node);
      for (const c of trailing ? children.slice(0, -1) : children) {
        if (!((bare || wrapped) && (c.kind === ts.SyntaxKind.OpenParenToken || c.kind === ts.SyntaxKind.CloseParenToken))) walk(c, owner);
      }
      if (ts.isClassDeclaration(node)) overrides(node, owner);
    };
    /** A call through a base class or interface may land in this class, so the general member depends on this one. */
    const overrides = (node: ts.ClassDeclaration, id: string): void => {
      const parents = (node.heritageClauses ?? []).flatMap((h) => h.types.map((t) => checker.getTypeAtLocation(t)));
      for (const member of node.members) {
        const to = owners.get(member);
        if (!to) continue;
        const line = lineOf(member.getStart(source));
        // The language calls these by itself, even when a line elsewhere also names them.
        if (member.name && IMPLICIT.test(member.name.getText(source))) link(id, to, line, false);
        if (ts.isConstructorDeclaration(member)) { link(id, to, line, true); continue; }
        for (const parent of parents) for (const d of parent.getProperty(member.name!.getText(source))?.declarations ?? []) {
          // A shape written as `type Saver = { save(): void }` is one piece of code, which then stands for its members.
          const from = owners.get(d) ?? ownerOf(d);
          if (from && byId.get(from)!.kind !== 'file') link(from, to, line, false);
        }
      }
    };
    // Imports first, whatever their position, because hashes depend on them.
    for (const s of source.statements) if (ts.isImportDeclaration(s)) walk(s, fileId);
    for (const s of source.statements) if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) {
      const from = required(d.initializer)?.text;
      if (from === undefined) continue;
      if (ts.isIdentifier(d.name)) imports.set(d.name.text, `${from}#${d.initializer!.getText(source)}`);
      else for (const e of d.name.elements) if (ts.isBindingElement(e) && ts.isIdentifier(e.name)) imports.set(e.name.text, `${from}#${(e.propertyName ?? e.name).getText(source)}`);
    }
    for (const s of source.statements) if (!ts.isImportDeclaration(s)) walk(s, fileId);
    for (const [id, words] of own) byId.get(id)!.hash = createHash('sha1').update(words.join('\u0001')).digest('hex').slice(0, 16);
  }
  for (const { from, file, line } of handed) if (defaults[file]) link(from, defaults[file], line, false);
  // The parser carries on past a mistake, but what it makes of the rest of the file is a guess.
  // Messages 8000 to 8999 are about TypeScript written in a JavaScript file, which reads well enough.
  const warnings = sources.flatMap(({ file, source }) => {
    const mistake = program.getSyntacticDiagnostics(source).find((d) => d.code < 8000 || d.code > 8999);
    return mistake ? [`${file} has a mistake on line ${source.getLineAndCharacterOfPosition(mistake.start ?? 0).line + 1} and may be read wrongly: ${ts.flattenDiagnosticMessageText(mistake.messageText, ' ')}`] : [];
  });
  return { nodes, edges: [...edges.values()], warnings, mentions, defaults };
}

/** Finds the file an import means, with the aliases of the package the importing file belongs to. */
function resolver(root: string, files: string[], host: ts.CompilerHost): NonNullable<ts.CompilerHost['resolveModuleNameLiterals']> {
  interface Rules { options: ts.CompilerOptions; cache: ts.ModuleResolutionCache }
  const rules = (options: ts.CompilerOptions): Rules => ({ options, cache: ts.createModuleResolutionCache(root, host.getCanonicalFileName, options) });
  const plain = rules(OPTIONS);
  const known = new Map<string, Rules>();
  /** Aliases come from the nearest settings that set any, so a package's own go before the ones at the top. */
  const rulesFor = (folder: string): Rules => {
    let found = known.get(folder);
    if (!found) {
      const own = aliases(folder);
      const up = path.dirname(folder);
      found = own ? rules({ ...OPTIONS, ...own }) : folder === root || up === folder ? plain : rulesFor(up);
      known.set(folder, found);
    }
    return found;
  };
  const own = new Set(files.map((f) => path.join(root, f)));
  let packages: Map<string, { folder: string; json: PackageJson }> | undefined;
  return (names, from, redirect, _options, source) => {
    const { options, cache } = rulesFor(path.dirname(path.resolve(from)));
    return names.map((n) => {
      const found = ts.resolveModuleName(n.text, from, options, host, cache, redirect, ts.getModeForUsageLocation(source, n, options));
      if (found.resolvedModule && own.has(path.normalize(found.resolvedModule.resolvedFileName))) return found;
      const name = /^(?:@[^/]+\/)?[^./@#][^/]*/.exec(n.text)?.[0];
      const at = name === undefined ? undefined : (packages ??= packagesOf(root, files)).get(name);
      const file = at && sourceOf(at.folder, at.json, `.${n.text.slice(name!.length)}`, own);
      return file ? { resolvedModule: { resolvedFileName: file, extension: path.extname(file), isExternalLibraryImport: false } } : found;
    });
  };
}

interface PackageJson { name?: unknown; exports?: unknown; source?: unknown; module?: unknown; main?: unknown; types?: unknown }

/** The packages kept in this project, by name. */
function packagesOf(root: string, files: string[]): Map<string, { folder: string; json: PackageJson }> {
  const folders = new Set<string>();
  for (const f of files) for (let dir = path.dirname(f); !folders.has(dir); dir = path.dirname(dir)) folders.add(dir);
  const found = new Map<string, { folder: string; json: PackageJson }>();
  for (const dir of folders) {
    const folder = path.join(root, dir);
    try {
      const json = JSON.parse(ts.sys.readFile(path.join(folder, 'package.json')) ?? 'null') as PackageJson | null;
      if (typeof json?.name === 'string') found.set(json.name, { folder, json });
    } catch { /* not a package that can be read */ }
  }
  return found;
}

/**
 * The code behind one entry of a package in the same project. Its package.json usually names what the build makes,
 * such as `dist/index.js`, which may not exist and is not what anyone edits. So look for the source it is made from.
 */
function sourceOf(folder: string, json: PackageJson, entry: string, own: Set<string>): string | undefined {
  const texts = (v: unknown): string[] => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(texts) : []);
  const exports = json.exports && typeof json.exports === 'object' && Object.keys(json.exports).some((k) => k.startsWith('.')) ? json.exports as Record<string, unknown> : { '.': json.exports };
  const targets = Object.entries(exports).flatMap(([key, value]) => {
    const [before, after] = key.split('*') as [string, string?];
    if (after === undefined) return key === entry ? texts(value) : [];
    return entry.startsWith(before) && entry.endsWith(after) && entry.length >= key.length ? texts(value).map((t) => t.replaceAll('*', entry.slice(before.length, entry.length - after.length))) : [];
  });
  if (entry === '.') targets.push(...[json.source, json.module, json.main, json.types].flatMap(texts), 'index');
  else targets.push(entry);
  for (const target of targets) {
    const plain = path.posix.normalize(target).replace(/(\.d)?\.[cm]?[jt]sx?$/, '');
    const bare = plain.replace(/^(dist|build|lib|out)\/((esm|cjs|types)\/)?/, '');
    for (const base of [plain, `src/${bare}`, bare]) for (const name of [base, `${base}/index`]) for (const end of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']) {
      const file = path.join(folder, name + end);
      if (own.has(file)) return file;
    }
  }
  return undefined;
}

/**
 * The import aliases set in a folder's tsconfig.json, or jsconfig.json where there is no TypeScript, if there are any.
 * They are often kept in a shared file that this one extends, so the whole chain is read.
 */
function aliases(folder: string): ts.CompilerOptions | undefined {
  const file = ['tsconfig.json', 'jsconfig.json'].map((name) => path.join(folder, name)).find((f) => ts.sys.fileExists(f));
  if (!file) return undefined;
  const own = aliasesIn(file);
  if (own) return own;
  // A project made with Vite keeps only references in tsconfig.json, and the settings in tsconfig.app.json beside it.
  const references = (ts.readConfigFile(file, ts.sys.readFile).config as { references?: unknown } | undefined)?.references;
  for (const r of Array.isArray(references) ? references as { path?: unknown }[] : []) {
    const target = typeof r?.path === 'string' ? path.resolve(folder, r.path) : '';
    // A reference to another folder is a package of its own, whose aliases are for the files in it.
    const found = path.dirname(target) === folder && ts.sys.fileExists(target) ? aliasesIn(target) : undefined;
    if (found) return found;
  }
  return undefined;
}

function aliasesIn(file: string): ts.CompilerOptions | undefined {
  const folder = path.dirname(file);
  const config = ts.readConfigFile(file, ts.sys.readFile).config as unknown;
  if (!config) return undefined;
  // Only the options are wanted, so the folder is not searched for files.
  const { paths, baseUrl, pathsBasePath } = ts.parseJsonConfigFileContent(config, { ...ts.sys, readDirectory: () => [] }, folder, undefined, file).options;
  if (!paths && !baseUrl) return undefined;
  const base = baseUrl ?? (typeof pathsBasePath === 'string' ? pathsBasePath : folder);
  return {
    ...(paths && { paths: Object.fromEntries(Object.entries(paths).map(([k, v]) => [k, v.map((p) => path.resolve(base, p))])) }),
    ...(baseUrl && { baseUrl })
  };
}

/** The parts of `a + b + c` from left to right. Each part is one level deeper than the next, and generated code can have thousands. */
function operands(node: ts.BinaryExpression): ts.Node[] {
  const parts: ts.Node[] = [];
  let at: ts.Expression = node;
  for (; ts.isBinaryExpression(at); at = at.left) parts.push(at.right, at.operatorToken);
  return [at, ...parts.reverse()];
}

/** Whether evaluating this runs other code, leaving out functions that are only defined here. */
function callsNow(node: ts.Node): boolean {
  if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node)) return true;
  if (ts.isBinaryExpression(node)) return operands(node).some(callsNow);
  return !ts.isFunctionLike(node) && !ts.isClassLike(node) && ts.forEachChild(node, callsNow) === true;
}

/** Whether a parameter is a name and nothing else, so that an arrow function may be written without brackets around it. */
function lone(p: ts.ParameterDeclaration): boolean {
  return ts.isIdentifier(p.name) && !p.type && !p.initializer && !p.dotDotDotToken && !p.questionToken && !p.modifiers?.length;
}

/** Whether this is the list in `module.exports = { rate, tax }`. */
function shares(node: ts.ObjectLiteralExpression): boolean {
  return ts.isBinaryExpression(node.parent) && node.parent.right === node && /^(module\.)?exports$/.test(node.parent.left.getText());
}

/** `exports.rate = function () {}` and its kin, which is how older JavaScript writes a function for other files. */
function exported(node: ts.Node): ts.BinaryExpression & { right: ts.ArrowFunction | ts.FunctionExpression | ts.ClassExpression } | undefined {
  const set = ts.isExpressionStatement(node) ? node.expression : undefined;
  if (!set || !ts.isBinaryExpression(set) || set.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return undefined;
  if (!ts.isArrowFunction(set.right) && !ts.isFunctionExpression(set.right) && !ts.isClassExpression(set.right)) return undefined;
  let at: ts.Expression = set.left;
  while (ts.isPropertyAccessExpression(at) && !(ts.isIdentifier(at.expression) && at.expression.text === 'module' && at.name.text === 'exports')) at = at.expression;
  const shared = ts.isPropertyAccessExpression(at) || (ts.isIdentifier(at) && at.text === 'exports' && at !== set.left);
  return shared ? set as ReturnType<typeof exported> : undefined;
}

/** Whether the brackets around a value only help it over a line break, as in `return ( <p /> )`. Elsewhere they may decide what is worked out first. */
function optional(node: ts.ParenthesizedExpression): boolean {
  const inner = node.expression;
  const whole = ts.isReturnStatement(node.parent) || ts.isVariableDeclaration(node.parent) || ts.isArrowFunction(node.parent);
  return ts.isJsxElement(inner) || ts.isJsxSelfClosingElement(inner) || ts.isJsxFragment(inner) || (whole && !ts.isObjectLiteralExpression(inner));
}

/** What a reader sees of text in JSX: line breaks and the spaces around them are only there for whoever edits it. */
function pageText(text: string): string {
  const lines = text.split(/\r?\n/);
  return lines.map((l, i) => { const start = i > 0 ? l.trimStart() : l; return i < lines.length - 1 ? start.trimEnd() : start; }).filter(Boolean).join(' ');
}

/** The module named by `require('x')` or `require('x').part`, when this is one. */
function required(node: ts.Node | undefined): ts.StringLiteralLike | undefined {
  let n = node;
  while (n && ts.isPropertyAccessExpression(n)) n = n.expression;
  const name = n && ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'require' && n.arguments.length === 1 ? n.arguments[0] : undefined;
  return name && ts.isStringLiteralLike(name) ? name : undefined;
}

/** Whether calling this makes a test, as `it.only` and `test.each(rows)` do, or a group of them, as `describe` and `test.describe` do. Hooks and steps are neither. */
function testCall(node: ts.Expression): 'test' | 'group' | undefined {
  let n: ts.Expression = node;
  const parts: string[] = [];
  while (ts.isPropertyAccessExpression(n) || ts.isCallExpression(n) || ts.isTaggedTemplateExpression(n)) {
    if (ts.isPropertyAccessExpression(n)) parts.push(n.name.text);
    n = ts.isTaggedTemplateExpression(n) ? n.tag : n.expression;
  }
  const root = ts.isIdentifier(n) ? n.text : '';
  if (GROUP_CALLS.has(root) || (TEST_CALLS.has(root) && parts.some((p) => GROUP_CALLS.has(p)))) return 'group';
  return TEST_CALLS.has(root) && !parts.some((p) => NOT_TESTS.test(p)) ? 'test' : undefined;
}

/** What a test is called: the text itself, or the code that works it out while the tests run. Undefined when this holds no test. */
function titleOf(call: ts.CallExpression, source: ts.SourceFile): string | undefined {
  const [title, ...rest] = call.arguments;
  if (!title) return undefined;
  if (ts.isStringLiteralLike(title)) return title.text;
  if (ts.isTemplateExpression(title)) return title.getText(source).slice(1, -1);
  if (ts.isFunctionExpression(title) && title.name) return title.name.text;
  if (ts.isFunctionLike(title) || rest.length === 0) return undefined;
  return title.getText(source).replace(/\s+/g, ' ').slice(0, 80);
}
