import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ask, findPython } from '../src/project.ts';
import { describe } from '../src/text.ts';
import { names, reached, repo } from './helpers.ts';

test('TypeScript: follows calls through re-exports, renames, namespaces, methods and interfaces', async (t) => {
  const { project } = await repo(t, {
    'src/price.ts': 'export const RATE = 0.2;\nexport function tax(n: number) { return n * RATE; }\nexport default function gross(n: number) { return n + tax(n); }\n',
    'src/index.ts': "export { tax as vat } from './price.ts';\nexport * as money from './price.ts';\n",
    'src/store.ts': "import type { Saver } from './saver.ts';\nimport { vat } from './index.ts';\nexport class Shop {\n  #saver: Saver;\n  constructor(s: Saver) { this.#saver = s; }\n  sell(n: number) { this.#saver.save(vat(n)); return this; }\n  close = () => this.#total();\n  #total() { return 1; }\n}\n",
    'src/saver.ts': 'export interface Saver { save(n: number): void }\nexport class DiskSaver implements Saver { save(n: number) { write(n); } }\nfunction write(n: number) { return n; }\n',
    'src/page.tsx': "import { money } from './index.ts';\nexport function Price(p: { n: number }) { return <b>{money.default(p.n)}</b>; }\nexport const Page = () => <Price n={2} />;\n",
    'test/shop.test.ts': "import { describe, it } from 'node:test';\nimport { Shop } from '../src/store.ts';\nconst make = () => new Shop({ save() {} });\ndescribe('shop', () => { it('sells', () => { [make()].map((s) => s.sell(1)); }); it('closes', () => { make().close(); }); });\n"
  });
  assert.deepEqual(reached(await project.whatIf(['src/price.ts#RATE'])), { RATE: '0', tax: '1', gross: '2', 'Shop.sell': '2', Price: '3', 'shop > sells': '3', Page: '4' });
  const write = await project.whatIf(['src/saver.ts#write']);
  assert.equal(reached(write)['DiskSaver.save'], '1');
  assert.equal(reached(write)['Saver.save'], '2?', 'a call through the interface may land in the class');
  assert.deepEqual(names(write, write.tests), ['shop > sells']);
  const total = await project.whatIf(['src/store.ts#Shop.#total']);
  assert.deepEqual(names(total, total.tests), ['shop > closes']);
});

test('TypeScript: finds tests whose names are worked out while they run, and tells them from groups, hooks and steps', async (t) => {
  const { project } = await repo(t, {
    'add.ts': 'export function add(n: number) { return n + 1; }\n',
    'add.test.ts': "import { test, describe, it } from 'node:test';\nimport { add } from './add.ts';\nfor (const c of [{ name: 'a', n: 1 }]) test(c.name, () => { add(c.n); });\nit(function named() { add(1); });\ntest(() => { add(2); });\n",
    'page.spec.ts': "import { test } from '@playwright/test';\nimport { add } from './add.ts';\ntest.beforeEach('sign in', async () => {});\ntest.describe('page', () => {\n  test('adds', async () => { await test.step('first', () => { add(1); }); });\n  test('rests', async () => {});\n});\n"
  });
  const tests = (await project.facts()).nodes.filter((n) => n.kind === 'test').map((n) => n.name).sort();
  assert.deepEqual(tests, ['c.name', 'named', 'page > adds', 'page > rests', 'unnamed test']);
  const r = await project.whatIf(['add.ts#add']);
  assert.deepEqual(names(r, r.tests).filter((n) => n !== 'page > rests'), ['c.name', 'named', 'page > adds', 'unnamed test']);
  assert.deepEqual(r.commands, ['node --test add.test.ts', 'npx playwright test page.spec.ts']);
});

test('TypeScript: overload signatures belong to the function they describe', async (t) => {
  const SIZE = 'export function size(x: string): number;\nexport function size(x: number): number;\nexport function size(x: unknown) { return String(x).length; }\nexport class Box {\n  fit(x: string): boolean;\n  fit(x: number): boolean;\n  fit(x: unknown) { return size(x as string) > 0; }\n}\ndeclare function outside(x: number): number;\nexport const twice = (n: number) => outside(n) * 2;\n';
  const { project, write } = await repo(t, {
    'size.ts': SIZE,
    'size.test.ts': "import { test } from 'node:test';\nimport { Box } from './size.ts';\ntest('fits', () => { new Box().fit(1); });\n"
  });
  const nodes = (await project.facts()).nodes.filter((n) => n.file === 'size.ts' && n.kind !== 'file');
  assert.deepEqual(nodes.map((n) => `${n.name} ${n.start}-${n.end}`).sort(), ['Box 4-8', 'Box.fit 5-7', 'outside 9-9', 'size 1-3', 'twice 10-10']);
  assert.deepEqual(reached(await project.whatIf(['size.ts#size'])), { size: '0', 'Box.fit': '1', fits: '2' });
  await write({ 'size.ts': SIZE.replace('size(x: number): number', 'size(x: bigint): number') });
  assert.deepEqual((await project.compare()).changes.map((c) => `${c.kind} ${c.node.name}`), ['edited size']);
});

test('TypeScript: follows import aliases from a shared tsconfig, a base folder, or a jsconfig', async (t) => {
  const LIB = { 'lib/src/deep.ts': 'export function deep() { return 1; }\n' };
  const shared = await repo(t, {
    ...LIB,
    'tsconfig.base.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "@lib/*": ["lib/src/*"] } } }',
    'tsconfig.json': '{\n  // Shared settings.\n  "extends": "./tsconfig.base.json"\n}',
    'app/main.ts': "import { deep } from '@lib/deep';\nimport { deep as again } from 'lib/src/deep';\nexport const viaAlias = () => deep();\nexport const viaBase = () => again();\n"
  });
  assert.deepEqual(reached(await shared.project.whatIf(['lib/src/deep.ts#deep'])), { deep: '0', viaAlias: '1', viaBase: '1' });
  // Two packages may mean different things by the same alias. A folder with settings but no aliases of its own uses the ones above it.
  const packages = await repo(t, {
    'tsconfig.json': '{ "compilerOptions": { "paths": { "~/*": ["./shared/*"] } } }',
    'shared/deep.ts': 'export const deep = () => 0;\n',
    'packages/a/tsconfig.json': '{ "compilerOptions": { "paths": { "~/*": ["./src/*"] } } }',
    'packages/a/src/deep.ts': 'export const deep = () => 1;\n',
    'packages/a/src/main.ts': "import { deep } from '~/deep';\nexport const inA = () => deep();\n",
    'packages/b/tsconfig.json': '{ "compilerOptions": { "strict": true } }',
    'packages/b/src/main.ts': "import { deep } from '~/deep';\nexport const inB = () => deep();\n"
  });
  assert.deepEqual(reached(await packages.project.whatIf(['packages/a/src/deep.ts#deep'])), { deep: '0', inA: '1' });
  assert.deepEqual(reached(await packages.project.whatIf(['shared/deep.ts#deep'])), { deep: '0', inB: '1' });
  const vite = await repo(t, {
    'tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.node.json" }, { "path": "./tsconfig.app.json" }, { "path": "./other" }] }',
    'tsconfig.node.json': '{ "include": ["vite.config.ts"] }',
    'tsconfig.app.json': '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } }, "include": ["src"] }',
    'src/deep.ts': 'export const deep = () => 1;\n',
    'src/main.ts': "import { deep } from '@/deep';\nexport const viaReference = () => deep();\n"
  });
  assert.deepEqual(reached(await vite.project.whatIf(['src/deep.ts#deep'])), { deep: '0', viaReference: '1' });
  const plain = await repo(t, {
    'lib/src/deep.js': 'export function deep() { return 1; }\n',
    'jsconfig.json': '{ "compilerOptions": { "paths": { "#lib/*": ["./lib/src/*"] } } }',
    'app/main.js': "import { deep } from '#lib/deep';\nexport const viaAlias = () => deep();\n"
  });
  assert.deepEqual(reached(await plain.project.whatIf(['lib/src/deep.js#deep'])), { deep: '0', viaAlias: '1' });
});

test('TypeScript: a package of the same workspace is followed into its source, built and installed or not', async (t) => {
  const { root, project, write } = await repo(t, {
    '.gitignore': 'node_modules\ndist\n',
    'packages/core/package.json': '{ "name": "@acme/core", "exports": { ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" }, "./tools/*": "./dist/tools/*.js" } }',
    'packages/core/src/index.ts': "export { add } from './add.ts';\n",
    'packages/core/src/add.ts': 'export const add = (n: number) => n + 1;\n',
    'packages/core/src/tools/shout.ts': 'export const shout = (s: string) => s.toUpperCase();\n',
    'packages/plain/package.json': '{ "name": "plain", "main": "lib/main.js" }',
    'packages/plain/src/main.ts': 'export const plain = () => 1;\n',
    'packages/app/package.json': '{ "name": "app" }',
    'packages/app/use.ts': "import { add } from '@acme/core';\nimport { shout } from '@acme/core/tools/shout';\nimport { plain } from 'plain';\nimport { gone } from '@acme/core/missing';\nexport const one = () => add(1);\nexport const two = () => shout('a');\nexport const three = () => plain() + gone;\n"
  });
  const check = async () => {
    assert.deepEqual(reached(await project.whatIf(['packages/core/src/add.ts#add'])), { add: '0', one: '1' });
    assert.deepEqual(reached(await project.whatIf(['packages/core/src/tools/shout.ts#shout'])), { shout: '0', two: '1' });
    assert.deepEqual(reached(await project.whatIf(['packages/plain/src/main.ts#plain'])), { plain: '0', three: '1' });
  };
  await check();
  // Installed and built, the import leads to the build, which is not what anyone edits.
  await write({ 'packages/core/dist/index.js': 'export const add = (n) => n + 1;\n', 'packages/core/dist/index.d.ts': 'export declare const add: (n: number) => number;\n', 'node_modules/@acme/keep': '', 'packages/app/other.ts': 'export {};\n' });
  await fs.symlink('../../packages/core', path.join(root, 'node_modules/@acme/core'));
  await check();
});

test('JavaScript: require is an import, so a required file that fails to load stops the files that need it', async (t) => {
  const FILES = {
    'lib/rates.js': 'const table = build();\nfunction build() { return { vat: 0.2 }; }\nfunction rate(name) { return table[name]; }\nmodule.exports = { rate, other: require("./other.js") };\n',
    'lib/other.js': 'module.exports = function other() { return 1; };\n',
    'lib/price.js': "const { rate } = require('./rates.js');\nconst path = require('node:path');\nfunction gross(n) { return n * (1 + rate('vat')); }\nmodule.exports = { gross, join: path.join };\n",
    'lib/price.test.js': "const { test } = require('node:test');\nconst { gross } = require('./price.js');\ntest('gross works', () => { gross(1); });\n"
  };
  const { project, write } = await repo(t, FILES);
  const names = (await project.facts()).nodes.filter((n) => n.kind !== 'file').map((n) => n.name).sort();
  assert.deepEqual(names, ['build', 'gross', 'gross works', 'other', 'rate', 'table'], 'a line that only requires is not a value of its own');
  assert.deepEqual(reached(await project.whatIf(['lib/rates.js#rate'])), { rate: '0', gross: '1', 'gross works': '2' });
  // Nothing in other.js is used by name, so only loading it ties the files together.
  const other = await project.whatIf(['lib/other.js#(file)']);
  assert.deepEqual(other.hits.map((h) => `${h.id} ${h.distance}`), ['lib/other.js#(file) 0', 'lib/rates.js#(file) 1', 'lib/price.js#(file) 2', 'lib/price.js#gross 2', 'lib/price.test.js#(file) 3', 'lib/price.test.js#gross works 3']);
  await write({ 'lib/price.js': FILES['lib/price.js'].replace('./rates.js', './other.js') });
  assert.deepEqual((await project.compare()).changes.map((c) => c.id).sort(), ['lib/price.js#(file)', 'lib/price.js#gross'], 'requiring another file changes the code that uses the name');
});

test('Python: follows imports, inheritance, attributes, return types and pytest fixtures', async (t) => {
  const { project } = await repo(t, {
    'lib/pyproject.toml': '',
    'lib/src/shop/__init__.py': 'from .core import Shop\n',
    'lib/src/shop/tax.py': 'RATE = 0.2\ndef tax(n):\n    return n * RATE\n',
    'lib/src/shop/core.py': 'from . import tax as t\nfrom .store import Store, open_store\n\nclass Base:\n    def __init__(self):\n        self.store = Store()\n    def total(self, n):\n        return n + t.tax(n)\n\nclass Shop(Base):\n    def sell(self, n):\n        self.store.save(self.total(n))\n    def __exit__(self, *a):\n        open_store().close()\n',
    'lib/src/shop/store.py': 'class Store:\n    def save(self, n):\n        pass\n    def close(self):\n        pass\n\ndef open_store() -> "Store":\n    return Store()\n',
    'lib/tests/conftest.py': 'import pytest\nfrom shop import Shop\n\n@pytest.fixture\ndef shop() -> Shop:\n    return Shop()\n',
    'lib/tests/test_shop.py': 'from shop.tax import tax\n\ndef test_sell(shop):\n    shop.sell(1)\n\nclass TestTax:\n    def test_tax(self):\n        assert tax(1) == 0.2\n'
  });
  const rate = await project.whatIf(['lib/src/shop/tax.py#RATE']);
  assert.deepEqual(reached(rate), { RATE: '0', tax: '1', 'Base.total': '2', 'TestTax.test_tax': '2', 'Shop.sell': '3', test_sell: '4' });
  assert.deepEqual(rate.commands, ['(cd lib && python3 -m pytest tests/test_shop.py::TestTax::test_tax tests/test_shop.py::test_sell)']);
  assert.deepEqual(names(rate, (await project.whatIf(['lib/src/shop/store.py#Store.save'])).tests), ['test_sell']);
  assert.equal(reached(await project.whatIf(['lib/src/shop/store.py#Store.close']))['Shop.__exit__'], '1');
});

test('Python: the condition of a block at the top of a file is part of the file', async (t) => {
  const TOP = 'from flags import ready, Lost\n\nif ready(1):\n    LIMIT = 1\nelse:\n    LIMIT = 2\n\ntry:\n    SIZE = 1\nexcept Lost:\n    SIZE = 2\n';
  const { project, write } = await repo(t, {
    'flags.py': 'class Lost(Exception):\n    pass\n\ndef ready(n):\n    return n > 0\n', 'top.py': TOP, 'test_top.py': 'import top\n\ndef test_top():\n    pass\n'
  });
  for (const id of ['flags.py#ready', 'flags.py#Lost']) { const r = await project.whatIf([id]); assert.deepEqual(names(r, r.tests), ['test_top'], id); }
  await write({ 'top.py': TOP.replace('ready(1)', 'ready(2)') });
  assert.deepEqual((await project.compare()).changes.map((c) => c.id), ['top.py#(file)']);
});

test('Python: every test below a conftest.py depends on it, and a fixture may go by another name', async (t) => {
  const { project } = await repo(t, {
    'lib.py': 'def everywhere():\n    pass\n\ndef hook():\n    pass\n\ndef named():\n    pass\n',
    'app/conftest.py': 'import pytest\nfrom lib import everywhere, hook\n\n@pytest.fixture(autouse=True)\ndef auto():\n    everywhere()\n\ndef pytest_collection_modifyitems(items):\n    hook()\n',
    'app/deep/test_in.py': 'import pytest\nfrom lib import named\n\n@pytest.fixture(name="short")\ndef make_it():\n    return named()\n\ndef test_in(short):\n    pass\n\ndef test_plain():\n    pass\n',
    'app/tool.py': 'def tool():\n    pass\n', 'test_out.py': 'def test_out():\n    pass\n'
  });
  const seen = async (id: string) => { const r = await project.whatIf([id]); return names(r, r.tests); };
  assert.deepEqual(await seen('lib.py#everywhere'), ['test_in', 'test_plain']);
  assert.deepEqual(await seen('lib.py#hook'), ['test_in', 'test_plain']);
  assert.equal(reached(await project.whatIf(['lib.py#named'])).test_in, '2', 'the test names the fixture as it is called');
  assert.equal((await project.whatIf(['app/conftest.py#(file)'])).nodes['app/tool.py#(file)'], undefined, 'other code does not load it');
});

test('Python: reads functions and tests defined inside a with, for or while block', async (t) => {
  const { project } = await repo(t, {
    'made.py': 'import warnings\n\ndef names():\n    return ["a"]\n\ndef core():\n    return 1\n\nwith warnings.catch_warnings():\n    def quiet():\n        return core()\n\nfor name in names():\n    def looped():\n        return core()\n\nfor name in names():\n    print(name)\n',
    'test_made.py': 'import warnings\nfrom made import quiet, looped\n\nwith warnings.catch_warnings():\n    def test_quiet():\n        quiet()\n\n    class TestLooped:\n        def test_looped(self):\n            looped()\n'
  });
  const core = await project.whatIf(['made.py#core']);
  assert.deepEqual(reached(core), { core: '0', quiet: '1', looped: '1', test_quiet: '2', 'TestLooped.test_looped': '2' });
  assert.equal((await project.whatIf(['made.py#names'])).tests.length, 2, 'the loop runs while the file loads');
});

test('Python: finds tests in a class inside a class, and code that uses the inner class', async (t) => {
  const { project } = await repo(t, {
    'shape.py': 'def area(n):\n    return n * n\n\nclass Shape:\n    class Size:\n        def of(self, n):\n            return area(n)\n\ndef measure():\n    return Shape.Size().of(2)\n',
    'test_shape.py': 'from shape import area\n\nclass TestShape:\n    class TestArea:\n        def test_square(self):\n            assert area(2) == 4\n\n    class Helper:\n        def test_not_collected(self):\n            area(1)\n'
  });
  const area = await project.whatIf(['shape.py#area']);
  assert.deepEqual(names(area, area.tests), ['TestShape.TestArea.test_square']);
  assert.deepEqual(area.commands, ['python3 -m pytest test_shape.py::TestShape::TestArea::test_square']);
  assert.equal(reached(area)['Shape.Size.of'], '1');
  assert.equal(reached(area).measure, '2');
  assert.equal(reached(await project.whatIf(['shape.py#Shape.Size'])).Shape, '1', 'whoever uses the outer class may rely on the inner one');
});

test('Go: follows packages, methods, generics, interfaces and init', async (t) => {
  const { project } = await repo(t, {
    'svc/go.mod': 'module example.com/svc\n\ngo 1.22\n',
    'svc/money/money.go': 'package money\n\nimport "strings"\n\nconst Rate = 2\n\nfunc Tax(n int) int { return n * Rate }\n\nfunc Map[T any](in []T, f func(T) T) []T { for i := range in { in[i] = f(in[i]) }; return in }\n\nfunc Loud(s string) string { return strings.ToUpper(s) }\n',
    'svc/shop/shop.go': 'package shop\n\nimport "example.com/svc/money"\n\ntype Saver interface{ Save(n int) error }\n\ntype Shop struct{ Out Saver }\n\nfunc (s *Shop) Sell(n int) error { return s.Out.Save(money.Tax(n)) }\n\nfunc All(in []int) []int { return money.Map(in, money.Tax) }\n',
    'svc/shop/disk.go': 'package shop\n\nvar names = map[string]int{}\n\nfunc init() { fill() }\n\nfunc fill() { names["a"] = 1 }\n\ntype Disk struct{}\n\nfunc (Disk) Save(n int) error { return nil }\n',
    'svc/shop/shop_test.go': 'package shop\n\nimport "testing"\n\nfunc TestSell(t *testing.T) { s := &Shop{Out: Disk{}}; _ = s.Sell(1) }\n\nfunc TestAll(t *testing.T) { All(nil) }\n'
  });
  assert.deepEqual(project ? (await project.facts()).warnings : [], []);
  const rate = await project.whatIf(['svc/money/money.go#Rate']);
  assert.deepEqual(reached(rate), { Rate: '0', Tax: '1', All: '2', 'Shop.Sell': '2', TestAll: '3', TestSell: '3' });
  assert.deepEqual(rate.commands, ["(cd svc && go test ./shop -run '^(TestAll|TestSell)$')"]);
  assert.deepEqual(names(rate, (await project.whatIf(['svc/money/money.go#Map'])).tests), ['TestAll']);
  const save = reached(await project.whatIf(['svc/shop/disk.go#Disk.Save']));
  assert.equal(save['Saver.Save'], '1?');
  assert.equal(save.TestSell, '3?');
  assert.deepEqual((await project.whatIf(['svc/shop/disk.go#fill'])).tests.length, 2, 'init runs before every test in the package');
});

test('Go: a call through an interface written in place may land in any type that has its methods', async (t) => {
  const { project } = await repo(t, {
    'go.mod': 'module x\n',
    'x.go': 'package x\n\ntype cat struct{}\n\nfunc (cat) Speak() int { return 1 }\n\ntype dog struct{}\n\nfunc (dog) Sleep() {}\n\nfunc Run(a interface{ Speak() int }) int { return a.Speak() }\n\ntype Zoo struct{ star interface{ Speak() int } }\n\nfunc (z Zoo) Show() int { return z.star.Speak() }\n',
    'x_test.go': 'package x\n\nimport "testing"\n\nfunc TestRun(t *testing.T) { Run(nil) }\n\nfunc TestShow(t *testing.T) { Zoo{}.Show() }\n'
  });
  const speak = await project.whatIf(['x.go#cat.Speak']);
  assert.deepEqual(names(speak, speak.tests), ['TestRun', 'TestShow']);
  assert.equal(reached(speak).Run, '1?');
  assert.deepEqual((await project.whatIf(['x.go#dog.Sleep'])).tests, []);
});

test('Go: a type with a method of the same name but another signature is not taken to satisfy an interface', async (t) => {
  const { project } = await repo(t, {
    'go.mod': 'module x\n',
    'x.go': 'package x\n\nimport "net/http"\n\ntype Saver interface{ Save(n int, r *http.Request) error }\n\ntype right struct{}\n\nfunc (right) Save(n int, r *http.Request) error { return nil }\n\ntype short struct{}\n\nfunc (short) Save() {}\n\ntype other struct{}\n\nfunc (other) Save(s string, r *http.Request) error { return nil }\n\nfunc Run(s Saver) { s.Save(1, nil) }\n'
  });
  assert.equal(reached(await project.whatIf(['x.go#right.Save'])).Run, '2?');
  for (const type of ['short', 'other']) assert.equal(reached(await project.whatIf([`x.go#${type}.Save`])).Run, undefined, type);
});

test('methods a library calls by itself are followed, even when the project also calls them by name', async (t) => {
  const { project } = await repo(t, {
    'go.mod': 'module x\n',
    'color.go': 'package x\n\nimport "fmt"\n\ntype Color int\n\nfunc (c Color) String() string { return "red" }\n\nfunc (c Color) Set(a, b, d int) {}\n\nfunc Paint() string { return fmt.Sprint(Color(1)) }\n\nfunc direct(c Color) string { c.Set(1, 2, 3); return c.String() }\n',
    'money.py': 'class Money:\n    def __str__(self):\n        return "1"\n\n    def plain(self):\n        return 1\n\ndef show():\n    return "%s" % Money()\n\ndef direct(m: Money):\n    return m.__str__() + m.plain()\n',
    'money.ts': 'export class Money {\n  toJSON() { return 1; }\n  plain() { return 1; }\n}\nexport const show = () => JSON.stringify(new Money());\nexport const direct = (m: Money) => m.toJSON() + m.plain();\n'
  });
  assert.equal(reached(await project.whatIf(['color.go#Color.String'])).Paint, '2?');
  assert.equal(reached(await project.whatIf(['money.py#Money.__str__'])).show, '2?');
  assert.equal(reached(await project.whatIf(['money.ts#Money.toJSON'])).show, '2?');
  for (const [id, user] of [['color.go#Color.Set', 'Paint'], ['money.py#Money.plain', 'show'], ['money.ts#Money.plain', 'show']] as const) assert.equal(reached(await project.whatIf([id]))[user], undefined, id);
});

test('a file with a mistake becomes a warning, and the rest is still read', async (t) => {
  const { project } = await repo(t, { 'a.py': 'def broken(:\n', 'b.py': 'def fine():\n    pass\n', 'c.go': 'package c\nfunc (\n', 'd.ts': 'export function half( {\n' });
  const facts = await project.facts();
  assert.ok(facts.nodes.some((n) => n.id === 'b.py#fine'));
  assert.equal(facts.warnings.length, 3);
  assert.match(facts.warnings.join(), /a\.py could not be read.*c\.go could not be read/s);
  // TypeScript's parser carries on, so the file is read, but the report says not to trust it.
  assert.ok(facts.warnings.includes("d.ts has a mistake on line 2 and may be read wrongly: '}' expected."), facts.warnings.join());
  assert.ok(facts.nodes.some((n) => n.id === 'd.ts#half'));
  const flow = await repo(t, { 'typed.js': 'export function typed(n: number): number { return n; }\n' });
  assert.deepEqual((await flow.project.facts()).warnings, [], 'types written in a JavaScript file are not a mistake worth a warning');
});

test('changed code that cannot be read is listed with the files that cannot be traced', async (t) => {
  const { root, project, write } = await repo(t, { 'a.py': 'def a():\n    return 1\n', 'b.py': 'def b():\n    return 2\n', 'gone.py': 'def gone():\n    pass\n' });
  await write({ 'a.py': 'def a(:\n', 'b.py': 'def b():\n    return 3\n', 'new.go': 'package\n' });
  await fs.rm(path.join(root, 'gone.py'));
  const r = await project.compare();
  assert.deepEqual(r.changes.map((c) => `${c.kind} ${c.id}`).sort(), ['edited b.py#b', 'removed a.py#a', 'removed gone.py#gone']);
  assert.deepEqual(r.untraced, ['a.py', 'new.go']);
  assert.match(describe(r), /Also changed, but cannot be traced\. Run every test if these matter\n {2}a\.py\n {2}new\.go\n\nWarning: a\.py could not be read/);
});

test('a change that could not be read is not called no change', async (t) => {
  const { project, write } = await repo(t, { 'a.py': 'def a():\n    return 1\n', 'b.py': 'def b():\n    pass\n', 'c.py': 'def (\n' });
  assert.equal((await project.compare()).title, 'Nothing that can break has changed');
  await write({ 'c.py': 'def ((\n' });
  const r = await project.compare();
  assert.deepEqual([r.title, r.unread], ['1 changed code file could not be read, so what could break is not known', ['c.py']]);
});

test('a language reader that fails always says why', async () => {
  const node = (code: string) => ask(process.execPath, ['-e', code], {});
  await assert.rejects(node('console.error("first\\nlast line"); process.exit(1)'), /^Error: last line$/);
  await assert.rejects(node('process.exit(3)'), /^Error: stopped with code 3$/);
  await assert.rejects(node('process.kill(process.pid, "SIGKILL")'), /^Error: stopped by SIGKILL$/);
  await assert.rejects(node('console.log("not JSON")'), /unreadable answer/);
});

test('finds code loaded by name: pytest hooks, module names and scripts in another language', async (t) => {
  const { project } = await repo(t, {
    'plug/plugin.py': 'def helper():\n    pass\n\ndef pytest_configure(config):\n    helper()\n',
    'plug/__init__.py': '',
    'test_plug.py': 'def test_loads(pytester):\n    pytester.runpytest("-p", "plug.plugin")\n',
    'tools/run.py': 'def work():\n    pass\n\nif __name__ == "__main__":\n    work()\n',
    'app.test.ts': "import { spawnSync } from 'node:child_process';\nimport { test } from 'node:test';\nconst SCRIPT = 'tools/run.py';\ntest('runs', () => { spawnSync('python3', [SCRIPT]); });\n"
  });
  const helper = await project.whatIf(['plug/plugin.py#helper']);
  assert.equal(reached(helper).test_loads, '3?');
  assert.equal(reached(await project.whatIf(['tools/run.py#work'])).runs, '3?');
  // A plugin given by its path has its default export called, but nothing says that the other exports are.
  const plugin = await repo(t, {
    'tools/reporter.mjs': 'export default async function* report(source) { yield line(source); }\nexport const line = (s) => String(s);\nexport const spare = () => 1;\n',
    'app.test.ts': "import { spawnSync } from 'node:child_process';\nimport { test } from 'node:test';\ntest('reports', () => { spawnSync('node', ['--test-reporter', 'tools/reporter.mjs']); });\n"
  });
  assert.equal(reached(await plugin.project.whatIf(['tools/reporter.mjs#line'])).reports, '2?');
  assert.equal(reached(await plugin.project.whatIf(['tools/reporter.mjs#spare'])).reports, undefined);
});

test('a value worked out while a file loads can stop everything that loads it', async (t) => {
  const { project } = await repo(t, {
    'a.ts': 'export function size() { return 1; }\nconst later = () => size();\n', 'b.ts': "import { size } from './a.ts';\nconst n = size();\nexport const free = 1;\n",
    'b.test.ts': "import { test } from 'node:test';\nimport { free } from './b.ts';\ntest('loads b', () => { free; });\n",
    'm.py': 'def size():\n    return 1\n', 'test_m.py': 'import m\n\nLIMIT = m.size()\n\ndef test_plain():\n    pass\n',
    'go.mod': 'module x\n', 'g.go': 'package x\n\nfunc size() int { return 1 }\n\nvar n = size()\n', 'g_test.go': 'package x\n\nimport "testing"\n\nfunc TestPlain(t *testing.T) {}\n'
  });
  const seen = async (id: string) => { const r = await project.whatIf([id]); return names(r, r.tests); };
  assert.deepEqual(await seen('a.ts#size'), ['loads b']);
  assert.deepEqual(await seen('a.ts#later'), []);
  assert.deepEqual(await seen('m.py#size'), ['test_plain']);
  assert.deepEqual(await seen('g.go#size'), ['TestPlain']);
});

test('a web page named by its path or folder stands for the code it loads', async (t) => {
  const { project } = await repo(t, {
    'web/index.html': '<!doctype html>\n<!-- <script src="/src/old.ts"></script> -->\n<script type="module" src="/src/main.ts"></script>\n<script src="https://example.com/x.js"></script>\n',
    'web/src/main.ts': "import { show } from './show.ts';\nshow();\n", 'web/src/show.ts': 'export function show() {}\n', 'web/src/old.ts': 'export {};\n',
    'empty/index.html': '<p>Nothing to load.</p>\n',
    'test/page.test.ts': "import { test } from 'node:test';\ntest('builds', () => { new URL('../web', import.meta.url); });\ntest('opens', () => { open('web/index.html'); });\ntest('other', () => { new URL('../empty', import.meta.url); });\n",
    'test_page.py': 'def test_page():\n    open("web/index.html")\n'
  });
  const show = await project.whatIf(['web/src/show.ts#show']);
  assert.deepEqual(names(show, show.tests), ['builds', 'opens', 'test_page']);
  assert.equal(reached(show).builds, '2?');
  assert.deepEqual((await project.whatIf(['web/src/old.ts#(file)'])).tests, [], 'a script inside a comment is not loaded');
});

test('TypeScript: a file that exports nothing is still followed to the files that load it', async (t) => {
  const { project } = await repo(t, {
    'setup.ts': 'globalThis.name = "x";\n', 'late.js': 'globalThis.late = 1;\n',
    'a.test.ts': "import { test } from 'node:test';\nimport './setup.ts';\ntest('after setup', () => {});\n",
    'b.test.js': "const { test } = require('node:test');\nrequire('./late');\ntest('after late', () => {});\n"
  });
  for (const [file, name] of [['setup.ts', 'after setup'], ['late.js', 'after late']]) {
    const r = await project.whatIf([`${file}#(file)`]);
    assert.deepEqual(names(r, r.tests), [name]);
  }
});

test('TypeScript: taking a part out of an object or a file loaded later uses that part', async (t) => {
  const { project } = await repo(t, {
    'tool.ts': 'export function f() { return 1; }\nexport function g() { return 1; }\nexport const store = { a: 1 };\nexport interface Saver { save(): void; load(): void }\n',
    'a.test.ts': "import { test } from 'node:test';\nimport type { Saver } from './tool.ts';\ntest('later', async () => { const { f } = await import('./tool.ts'); f(); });\ntest('renamed', async () => { const { g: other } = await import('./tool.ts'); other(); });\nconst run = ({ save }: Saver) => save();\ntest('part', () => { run({ save() {}, load() {} }); });\ntest('none', () => {});\n"
  });
  for (const [name, wanted] of [['f', 'later'], ['g', 'renamed'], ['Saver.save', 'part']]) {
    const r = await project.whatIf([`tool.ts#${name}`]);
    assert.deepEqual(names(r, r.tests), [wanted]);
  }
});

test('TypeScript: a page loaded lazily is followed into the component it exports', async (t) => {
  const { project } = await repo(t, {
    'Page.tsx': 'export default function Page() { return <b />; }\n',
    'app.tsx': "import { lazy } from 'react';\nexport const Later = lazy(() => import('./Page'));\n",
    'app.test.tsx': "import { test } from 'node:test';\nimport { Later } from './app';\ntest('app', () => { <Later />; });\n"
  });
  const r = await project.whatIf(['Page.tsx#Page']);
  assert.deepEqual(reached(r), { Page: '0', Later: '1?', app: '2?' });
});

test('TypeScript: a method is used whether it is named after a dot or in brackets', async (t) => {
  const { project } = await repo(t, {
    'store.ts': 'export interface Store { save(): void; load(): void }\n',
    'a.test.ts': "import { test } from 'node:test';\nimport type { Store } from './store.ts';\ndeclare const s: Store;\ntest('brackets', () => { s['save'](); });\ntest('dot', () => { s.load(); });\n"
  });
  const r = await project.whatIf(['store.ts#Store.save']);
  assert.deepEqual(names(r, r.tests), ['brackets']);
});

test('TypeScript: a call through a type alias may land in any class that implements it', async (t) => {
  const { project } = await repo(t, {
    'saver.ts': 'export type Saver = { save(): void };\nexport class Disk implements Saver { save() { write(); } }\nfunction write() {}\nexport function run(s: Saver) { s.save(); }\n',
    'a.test.ts': "import { test } from 'node:test';\nimport { run } from './saver.ts';\ndeclare const s: any;\ntest('run', () => { run(s); });\n"
  });
  const r = await project.whatIf(['saver.ts#write']);
  assert.equal(reached(r).Saver, '2?');
  assert.deepEqual(names(r, r.tests), ['run']);
});

test('JavaScript: a name taken from require is used by the code that says it, not by everything in the file', async (t) => {
  const { project } = await repo(t, {
    'tool.js': 'function f() { return 1; }\nfunction h() { return 2; }\nmodule.exports = { f, h };\n',
    'a.test.js': "const { test } = require('node:test');\nconst { f } = require('./tool');\nconst h = require('./tool').h;\ntest('f', () => { f(); });\ntest('h', () => { h(); });\n"
  });
  const r = await project.whatIf(['tool.js#h']);
  assert.ok(!r.hits.some((h) => h.id === 'a.test.js#(file)' && h.sure && h.distance === 1), 'the line that requires it is not a use');
  assert.equal(reached(r).h, '1');
});

test('a list of exports does not use what it lists, so only the tests of the changed function are picked', async (t) => {
  const code = 'function f() { return 1; }\nfunction h() { return 2; }\n';
  const { project } = await repo(t, {
    'old.js': `${code}module.exports = { f, h };\n`, 'new.ts': `${code}export { f, h as other };\n`,
    'old.test.js': "const { test } = require('node:test');\nconst { f, h } = require('./old');\ntest('f', () => { f(); });\ntest('h', () => { h(); });\n",
    'new.test.ts': "import { test } from 'node:test';\nimport { f, other } from './new.ts';\ntest('f', () => { f(); });\ntest('h', () => { other(); });\n"
  });
  for (const file of ['old.js', 'new.ts']) {
    const r = await project.whatIf([`${file}#h`]);
    assert.deepEqual(names(r, r.tests), ['h'], file);
  }
});

test('JavaScript: functions written straight onto exports are code of their own', async (t) => {
  const { project } = await repo(t, {
    'tool.js': 'exports.f = function () { return g(); };\nmodule.exports.h = () => 2;\nfunction g() { return 1; }\n',
    'whole.js': 'module.exports = function () { return 1; };\n',
    'a.test.js': "const { test } = require('node:test');\nconst tool = require('./tool');\nconst { h } = require('./tool');\nconst whole = require('./whole');\ntest('f', () => { tool.f(); });\ntest('h', () => { h(); });\ntest('whole', () => { whole(); });\n"
  });
  for (const [id, wanted] of [['tool.js#g', 'f'], ['tool.js#h', 'h'], ['whole.js#module.exports', 'whole']]) {
    const r = await project.whatIf([id!]);
    assert.deepEqual(names(r, r.tests), [wanted]);
  }
});

test('TypeScript: indenting a page again is not a change, but other text or a lost space is', async (t) => {
  const page = (body: string): Record<string, string> => ({ 'page.tsx': `export const Page = () => { return <p>${body}</p>; };\n` });
  const { project, write } = await repo(t, page('\n  Two\n  lines <b>and</b> bold\n'));
  await write(page('\n      Two lines <b>and</b> bold\n    '));
  assert.deepEqual((await project.compare()).changes, []);
  for (const body of ['\n  Two\n  lines<b>and</b> bold\n', '\n  Three\n  lines <b>and</b> bold\n']) {
    await write(page(body));
    assert.equal((await project.compare()).changes.length, 1, body);
  }
});

test('TypeScript: brackets that only wrap a returned value are layout, but ones that group a sum are not', async (t) => {
  const { project, write } = await repo(t, { 'a.tsx': 'export const A = (p: { on: boolean }) => p.on && <b />;\nexport function f(a: number) { return a + 1 * 2; }\n' });
  await write({ 'a.tsx': 'export const A = (p: { on: boolean }) => (\n  p.on && (\n    <b />\n  )\n);\nexport function f(a: number) {\n  return (\n    a + 1 * 2\n  );\n}\n' });
  assert.deepEqual((await project.compare()).changes, []);
  await write({ 'a.tsx': 'export const A = (p: { on: boolean }) => p.on && <b />;\nexport function f(a: number) { return (a + 1) * 2; }\n' });
  assert.deepEqual((await project.compare()).changes.map((c) => c.node.name), ['f']);
});

test('JavaScript: knows the other names Mocha and Jasmine have for tests and groups', async (t) => {
  const { project } = await repo(t, { 'a.test.js': "describe('shop', () => { context('open', () => { specify('sells', () => {}); xit('later', () => {}); }); fdescribe('now', () => { fit('only', () => {}); }); });\n" });
  assert.deepEqual((await project.facts()).nodes.filter((n) => n.kind === 'test').map((n) => n.name), ['shop > open > sells', 'shop > open > later', 'shop > now > only']);
});

const GO = { 'go.mod': 'module shop\n\ngo 1.22\n', 'shop_test.go': 'package shop\n\nimport "testing"\n\nfunc TestF(t *testing.T) { F() }\n\nfunc TestNone(t *testing.T) {}\n' };

test('Go: a program kept beside a package, such as a generator, does not hide the package', async (t) => {
  const { project } = await repo(t, { ...GO,
    'gen.go': '//go:build ignore\n\npackage main\n\nfunc main() { write() }\n\nfunc write() {}\n',
    'shop.go': 'package shop\n\nfunc F() int { return g() }\n\nfunc g() int { return 1 }\n'
  });
  const r = await project.whatIf(['shop.go#g']);
  assert.deepEqual(names(r, r.tests), ['TestF']);
  assert.equal(reached(await project.whatIf(['gen.go#write'])).main, '1');
});

test('Go: a function written once for each system is followed in all of its files', async (t) => {
  const system = (n: number): string => `package shop\n\ntype T struct{}\n\nfunc (T) M() int { return ${n} }\n\nfunc g() int { return h${n}() }\n\nfunc h${n}() int { return ${n} }\n`;
  const { project } = await repo(t, { ...GO, 'a_darwin.go': system(1), 'a_linux.go': system(2), 'a_windows.go': system(3), 'shop.go': 'package shop\n\nfunc F() int { return g() + T{}.M() }\n' });
  for (const id of ['a_darwin.go#h1', 'a_linux.go#h2', 'a_windows.go#h3', 'a_darwin.go#T.M', 'a_windows.go#T.M']) {
    const r = await project.whatIf([id]);
    assert.deepEqual(names(r, r.tests), ['TestF'], id);
  }
});

test('Go: importing a package only for what it does when it loads is a change', async (t) => {
  const { project, write } = await repo(t, { ...GO, 'driver/driver.go': 'package driver\n\nfunc init() {}\n', 'shop.go': 'package shop\n\nfunc F() int { return 1 }\n' });
  await write({ 'shop.go': 'package shop\n\nimport _ "shop/driver"\n\nfunc F() int { return 1 }\n' });
  const r = await project.compare();
  assert.deepEqual(r.changes.map((c) => c.id), ['shop.go#(file)']);
  assert.deepEqual(names(r, r.tests), ['TestF', 'TestNone']);
});

test('Go: a comment that tells the compiler which file to embed or when to build is code', async (t) => {
  const code = (build: string, file: string): string => `// Words.\n\n//go:build ${build}\n\npackage shop\n\nimport _ "embed"\n\n// Page is a page.\n//\n//go:embed ${file}\nvar Page string\n\nfunc F() string { return Page }\n`;
  const { project, write } = await repo(t, { ...GO, 'shop.go': code('linux', 'a.html') });
  await write({ 'shop.go': code('linux', 'a.html').replace('Words', 'Other words').replace('is a page', 'is one page') });
  assert.deepEqual((await project.compare()).changes, []);
  await write({ 'shop.go': code('linux', 'b.html') });
  assert.deepEqual((await project.compare()).changes.map((c) => c.node.name), ['Page']);
  await write({ 'shop.go': code('!windows', 'a.html') });
  assert.deepEqual((await project.compare()).changes.map((c) => c.node.name), ['(file)']);
});

test('Go: TestMain is not a test of its own, but every test depends on it', async (t) => {
  const { project } = await repo(t, { ...GO, 'shop.go': 'package shop\n\nfunc F() int { return 1 }\n', 'main_test.go': 'package shop\n\nimport (\n\t"os"\n\t"testing"\n)\n\nfunc TestMain(m *testing.M) { os.Exit(m.Run()) }\n' });
  const r = await project.whatIf(['main_test.go#TestMain']);
  assert.deepEqual([names(r, r.tests), r.totalTests, r.commands, r.unwatched], [['TestF', 'TestNone'], 2, ["go test . -run '^(TestF|TestNone)$'"], []]);
});

test('Go: an example is a test when it says what it prints, and saying something else is a change', async (t) => {
  const code = (said: string): string => `package shop\n\nimport "fmt"\n\nfunc ExampleF() {\n\tfmt.Println(1)\n\t// ${said}\n}\n\nfunc ExampleF_more() {\n\tfmt.Println(2)\n\t// Just words.\n}\n`;
  const { project, write } = await repo(t, { ...GO, 'shop.go': 'package shop\n\nfunc F() int { return 1 }\n', 'example_test.go': code('Output: 1') });
  const kinds = Object.fromEntries((await project.facts()).nodes.map((n) => [n.name, n.kind]));
  assert.deepEqual([kinds.ExampleF, kinds.ExampleF_more], ['test', 'function']);
  await write({ 'example_test.go': code('Output: 3').replace('Just words', 'Other words') });
  const r = await project.compare();
  assert.deepEqual(r.changes.map((c) => c.node.name), ['ExampleF']);
});

test('Python: finds tests in a class that derives from the project\'s own test case', async (t) => {
  const { project } = await repo(t, {
    'base.py': 'import unittest\n\nclass Base(unittest.TestCase):\n    def setUp(self):\n        pass\n\nclass Further(Base):\n    pass\n',
    'tool.py': 'def f():\n    return 1\n',
    'test_tool.py': 'from base import Further\nfrom tool import f\n\nclass ToolSpec(Further):\n    def test_f(self):\n        f()\n\nclass Helper:\n    def test_nothing(self):\n        pass\n'
  });
  const r = await project.whatIf(['tool.py#f']);
  assert.deepEqual([names(r, r.tests), r.totalTests], [['ToolSpec.test_f'], 1]);
});

test('Python: knows what the fields of a dataclass hold', async (t) => {
  const store = (n: number): string => `class Store${n}:\n    def load(self):\n        return ${n}\n\n`;
  const { project } = await repo(t, {
    'shop.py': `from dataclasses import dataclass\n\n${[1, 2, 3, 4].map(store).join('')}@dataclass\nclass Shop:\n    store: Store2\n\n    def open(self):\n        return self.store.load()\n`,
    'test_shop.py': 'from shop import Shop\n\ndef test_open(shop: Shop):\n    shop.open()\n'
  });
  assert.equal(reached(await project.whatIf(['shop.py#Store2.load']))['Shop.open'], '1');
});

test('Python: a module of a package is not mistaken for the one of the same name that Python brings', async (t) => {
  const { project } = await repo(t, {
    'shop/__init__.py': '', 'shop/tools/__init__.py': '', 'shop/tools/json.py': 'def dumps(x):\n    return x\n', 'shop/money.py': 'def add():\n    return 1\n',
    'shop/a.py': 'import json\n\ndef own():\n    return json.dumps(1)\n', 'shop/b.py': 'from .tools import json\nfrom .money import add\n\ndef theirs():\n    return json.dumps(add())\n',
    'lib/queue.py': 'def put():\n    return 1\n', 'lib/main.py': 'import queue\n\ndef beside():\n    return queue.put()\n'
  });
  assert.deepEqual(Object.keys(reached(await project.whatIf(['shop/tools/json.py#dumps']))), ['dumps', 'theirs']);
  assert.deepEqual(Object.keys(reached(await project.whatIf(['lib/queue.py#put']))), ['put', 'beside']);
});

test('Python: a name defined twice, for one system and another, or as getter and setter, is followed to both', async (t) => {
  const { project } = await repo(t, {
    'tool.py': 'import sys\n\nif sys.platform == "win32":\n    def f():\n        return old()\nelse:\n    def f():\n        return 2\n\ndef old():\n    return 1\n\nclass Box:\n    @property\n    def size(self):\n        return 1\n\n    @size.setter\n    def size(self, value):\n        keep(value)\n\ndef keep(value):\n    pass\n',
    'test_tool.py': 'from tool import f, Box\n\ndef test_f():\n    f()\n\ndef test_box(box: Box):\n    box.size = 2\n'
  });
  for (const [name, wanted] of [['old', 'test_f'], ['keep', 'test_box']]) {
    const r = await project.whatIf([`tool.py#${name}`]);
    assert.ok(names(r, r.tests).includes(wanted!), name);
  }
});

test('Python: a fixture picks the tests that ask for it, by parameter, by name in text or through another fixture', async (t) => {
  const { project } = await repo(t, {
    'conftest.py': 'import pytest\nfrom shared import far\n\n@pytest.fixture\ndef db():\n    return 1\n\n@pytest.fixture\ndef user(db):\n    return db\n\n@pytest.fixture(autouse=True)\ndef clock():\n    return 1\n',
    'shared.py': 'import pytest\n\n@pytest.fixture\ndef far():\n    return 1\n',
    'test_a.py': 'import pytest\n\ndef test_parameter(db):\n    pass\n\ndef test_through(user):\n    pass\n\n@pytest.mark.usefixtures("db")\ndef test_mark():\n    pass\n\ndef test_asks(request):\n    request.getfixturevalue("db")\n\ndef test_far(far):\n    pass\n\ndef test_none():\n    pass\n'
  });
  const picked = async (id: string): Promise<string[]> => { const r = await project.whatIf([id]); return names(r, r.tests); };
  assert.deepEqual(await picked('conftest.py#db'), ['test_asks', 'test_mark', 'test_parameter', 'test_through']);
  assert.ok((await picked('shared.py#far')).includes('test_far'));
  assert.equal((await picked('conftest.py#clock')).length, 6);
});

test('Python: the newest version that starts is used to read the code', async (t) => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'aftershock-python-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const install = (name: string, code: number): Promise<void> => fs.writeFile(path.join(folder, name), `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 });
  assert.equal(await findPython([folder]), 'python3');
  for (const [name, code] of [['python3', 0], ['python3.9', 0], ['python3.12', 0], ['python3.14', 127], ['python3.12-config', 0]] as const) await install(name, code);
  assert.equal(await findPython([folder, path.join(folder, 'missing')]), 'python3.12');
});

test('TypeScript: importing only a type does not load the file it is in', async (t) => {
  const { project } = await repo(t, {
    'shop.ts': 'export interface Shop { open: boolean }\nstart();\nfunction start() {}\n',
    'type.test.ts': "import { test } from 'node:test';\nimport type { Shop } from './shop.ts';\ntest('type', () => { const s: Shop = { open: true }; });\n",
    'load.test.ts': "import { test } from 'node:test';\nimport './shop.ts';\ntest('load', () => {});\n"
  });
  const picked = async (id: string): Promise<string[]> => { const r = await project.whatIf([id]); return names(r, r.tests); };
  assert.deepEqual(await picked('shop.ts#start'), ['load']);
  assert.deepEqual(await picked('shop.ts#Shop'), ['type']);
});

test('a folder called build is read when it is among the sources, and not when it holds what was built', async (t) => {
  const { project } = await repo(t, { 'src/build/plan.ts': 'export const plan = () => 1;\n', 'packages/a/src/cli/build/go.py': 'def go():\n    pass\n', 'build/out.js': 'var out = 1;\n', 'packages/a/dist/index.js': 'var index = 1;\n' });
  assert.deepEqual([...new Set((await project.facts()).nodes.map((n) => n.file))].sort(), ['packages/a/src/cli/build/go.py', 'src/build/plan.ts']);
});

test('Python: values made from themselves or from each other do not stop the reader', async (t) => {
  const { project } = await repo(t, {
    'loop.py': 'def reader():\n    return f\n\nreader = reader()\na = b.make()\nb = a.make()\n\ndef f():\n    return a.go() + reader.go()\n',
    'test_loop.py': 'from loop import f\n\ndef test_f():\n    f()\n'
  });
  const r = await project.whatIf(['loop.py#f']);
  assert.deepEqual([names(r, r.tests), r.warnings], [['test_f'], []]);
});

test('a sum of thousands of parts, as in generated code, is read like any other', async (t) => {
  const sum = Array(3000).fill('1').join(' + ');
  const { project } = await repo(t, { 'a.py': `x = ${sum}\n`, 'a.ts': `export const y = ${sum};\n`, 'go.mod': 'module a\n', 'a.go': `package a\n\nvar z = ${sum}\n` });
  const { nodes, warnings } = await project.facts();
  assert.deepEqual([nodes.filter((n) => n.kind === 'value').map((n) => n.name).sort(), warnings], [['x', 'y', 'z'], []]);
});
