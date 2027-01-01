"""Reads Python files with the standard `ast` module and prints nodes and edges as JSON.

Input on stdin: {"root": "/path", "files": ["a.py", ...]}. The code is parsed, never run.
"""
import ast
import hashlib
import json
import os
import re
import sys
import threading

FUNCS = (ast.FunctionDef, ast.AsyncFunctionDef)
TEST_FILE = re.compile(r"(^|/)(test_[^/]*|[^/]*_test)\.py$")
IMPLICIT = re.compile(r"__\w+__$|(setUp|tearDown)(Class)?$|(setup|teardown)_(class|method)$")
# Django keeps the tests of an app in tests.py. Only what derives from a TestCase counts there, because pytest does not look in it by itself.
CASE_FILE = re.compile(r"(^|/)tests\.py$")
MAX_GUESSES = 3
STANDARD = set(sys.builtin_module_names) | {re.sub(r"\..*$", "", name) for name in os.listdir(os.path.dirname(os.__file__))} - {"site-packages", "test"}


class Module:
    def __init__(self, file, tree):
        self.file, self.tree = file, tree
        self.scope = {}  # name -> ("node", id) or ("class", id) or ("import", module, name or None)
        self.origins = {}  # local name -> where it was imported from, for hashing


class Reader:
    def __init__(self, root, files):
        self.nodes, self.edges, self.warnings = {}, {}, []
        self.modules, self.names, self.loose = {}, {}, {}
        self.classes = {}  # id -> {"methods": {}, "bases": [], "module": Module, "attrs": {}, "members": [], "body": [], "id": id}
        self.methods = {}  # method name -> [ids]
        self.returns = {}  # function id -> (Module, annotation)
        self.fixtures = {}  # file -> {name: id}
        self.asking = set()  # values whose kind is being worked out right now
        self.fixed = set()  # the ids of all fixtures
        self.twins = {}  # id -> [ids] that share its name, as on the two sides of an `if`
        self.mentions = []  # text that may be the path of a file
        self.todo = []  # (Module, owner id, class id or None, ast nodes)
        for file in files:
            try:
                with open(os.path.join(root, file), "rb") as f:
                    self.modules[file] = Module(file, ast.parse(f.read(), file))
            except (SyntaxError, ValueError, OSError, RecursionError, MemoryError) as e:
                self.warnings.append("%s could not be read: %s" % (file, e))
        for file in self.modules:
            parts = file[:-3].split("/")
            if parts[-1] == "__init__":
                parts.pop()
            for i in range(len(parts)):
                # Python looks for a module from the folders it was given, which are hardly ever packages themselves.
                inside = "/".join(parts[:i] + ["__init__.py"]) in self.modules if i else False
                (self.loose if inside else self.names).setdefault(".".join(parts[i:]), []).append(file)
        for module in self.modules.values():
            self.declare(module)
        for cls in self.classes.values():
            self.derived_case(cls)
        # Before the tests of a folder, pytest loads every conftest.py from there up, whether or not a test names anything in it.
        for file, module in self.modules.items():
            if any(self.nodes[i]["kind"] == "test" for i in module.own):
                for place in conftests(file):
                    if place in self.modules:
                        self.link(module.whole, self.modules[place].whole, 1)
        for module in self.modules.values():
            for cls in [c for c in self.classes.values() if c["module"] is module]:
                self.find_attrs(cls)
        for module, owner, cls, body in self.todo:
            Uses(self, module, owner, cls).run(body)

    def add(self, module, node, name, kind, own, also=()):
        ident = "%s#%s" % (module.file, name)
        n = 2
        while ident in self.nodes:
            ident, n = "%s#%s~%d" % (module.file, name, n), n + 1
        first = min([getattr(node, "lineno", 1)] + [d.lineno for d in getattr(node, "decorator_list", [])])
        last = getattr(node, "end_lineno", None) or max([1] + [getattr(s, "end_lineno", 1) for s in getattr(node, "body", [])])
        self.nodes[ident] = {"id": ident, "file": module.file, "name": name, "kind": kind, "start": first, "end": last, "hash": self.digest(module, own, also)}
        return ident

    def digest(self, module, own, also=()):
        text = list(also)
        for part in own:
            text.append(ast.dump(strip_doc(part)))
            text.extend(sorted({module.origins[n.id] for n in ast.walk(part) if isinstance(n, ast.Name) and n.id in module.origins}))
        return hashlib.sha1("\n".join(text).encode()).hexdigest()[:16]

    def link(self, source, target, line, sure=True):
        if source != target:
            old = self.edges.get((source, target))
            if old is None or (sure and not old["sure"]):
                self.edges[(source, target)] = {"from": source, "to": target, "line": line, "sure": sure}

    def define(self, module, name, what):
        """A file may define a name more than once, for one system or version and for another. Which one counts is only known when it runs."""
        before = module.scope.get(name)
        if before and before[0] in ("node", "class"):
            self.twins[what[1]] = self.twins.get(before[1], []) + [before[1]]
        module.scope[name] = what

    def find_module(self, name, near):
        """The file a dotted name means. Projects keep sources in different folders, so match by ending and prefer the closest."""
        found = self.names.get(name) or self.loose.get(name, [])
        if name.split(".")[0] in STANDARD:
            # `import json` means Python's own, even when some package here has a json.py, unless a script starts beside it.
            ending = name.replace(".", "/")
            places = {"", near.rpartition("/")[0]}
            found = [f for f in self.names.get(name, []) if re.sub(r"(/__init__)?\.py$", "", f) in {(p + "/" if p else "") + ending for p in places}]
        return max(found, key=lambda f: (len(os.path.commonprefix([f, near])), -len(f))) if found else None

    def declare(self, module):
        file = module.file
        for node in ast.walk(module.tree):
            if isinstance(node, ast.Import):
                for a in node.names:
                    module.scope.setdefault(a.asname or a.name.split(".")[0], ("import", a.name if a.asname else a.name.split(".")[0], None))
                    module.origins[a.asname or a.name.split(".")[0]] = a.name
            elif isinstance(node, ast.ImportFrom):
                base = node.module or ""
                if node.level:
                    folder = file.split("/")[:-1]
                    folder = folder[: len(folder) - node.level + 1]
                    base = ".".join(folder + ([base] if base else []))
                for a in node.names:
                    if a.name == "*":
                        other = self.find_module(base, file)
                        if other:
                            module.scope.setdefault("*" + other, ("star", other, None))
                    else:
                        module.scope.setdefault(a.asname or a.name, ("import", base, a.name))
                        module.origins[a.asname or a.name] = "%s.%s" % (base, a.name)
        is_test = bool(TEST_FILE.search(file))
        rest, pending = [], []
        for node in flatten(module.tree.body):
            if isinstance(node, FUNCS):
                test = is_test and node.name.startswith("test")
                ident = self.add(module, node, node.name, "test" if test else "function", [node])
                self.define(module, node.name, ("node", ident))
                self.returns[ident] = (module, node.returns)
                if any(is_fixture(d) for d in node.decorator_list):
                    self.fixtures.setdefault(file, {})[fixture_name(node)] = ident
                    self.fixed.add(ident)
                pending.append((ident, None, [node]))
            elif isinstance(node, ast.ClassDef):
                self.define(module, node.name, ("class", self.declare_class(module, node, "", is_test, pending)))
            elif isinstance(node, (ast.Assign, ast.AnnAssign)):
                targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                names = [n.id for t in targets for n in ast.walk(t) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store)]
                if names:
                    ident = self.add(module, node, ", ".join(names), "value", [node])
                    for n in names:
                        module.scope[n] = ("node", ident)
                    self.returns[ident] = (module, node.value if isinstance(node.value, ast.Call) else getattr(node, "annotation", None))
                    pending.append((ident, None, [node]))
                else:
                    rest.append(node)
            elif not isinstance(node, (ast.Import, ast.ImportFrom)):
                rest.append(node)
        # Words at the top of a file are a comment, like the ones at the top of a function.
        if rest and rest[0] is module.tree.body[0] and is_doc(rest[0]):
            rest = rest[1:]
        # A name that is imported and never said here is there for others to import, or for what its file does when it loads.
        said = {n.id for n in ast.walk(module.tree) if isinstance(n, ast.Name)}
        unsaid = sorted("%s as %s" % (module.origins.get(name, source), name) for source, name in brought(module.tree.body) if name not in said)
        whole = self.add(module, module.tree, "(file)", "file", rest, unsaid)
        module.whole = whole
        module.own = [i for i, _, _ in pending]
        self.nodes[whole]["start"] = 1
        pending.append((whole, None, rest))
        for ident, _, _ in pending:
            if self.nodes[ident]["kind"] == "test":
                self.link(ident, whole, self.nodes[ident]["start"])
        # pytest finds its hooks and fixtures by loading the file, so nothing in the code names them. In a conftest.py or a file of
        # tests, a fixture that is not automatic only runs for the tests that ask for it. Elsewhere it may be part of a plugin.
        asked = is_test or file.split("/")[-1] == "conftest.py"
        for ident, _, body in pending:
            first = body[0] if body else None
            # A value worked out while the file loads can stop everything that loads it.
            if isinstance(first, (ast.Assign, ast.AnnAssign)) and ident != whole and any(isinstance(n, ast.Call) for n in ast.walk(first)):
                self.link(whole, ident, first.lineno, False)
            if isinstance(first, FUNCS) and (first.name.startswith("pytest_") or any(is_fixture(d) for d in first.decorator_list) and not (asked and on_request(first))):
                self.link(whole, ident, first.lineno, False)
        self.todo.extend((module, i, c, b) for i, c, b in pending)

    def declare_class(self, module, node, prefix, is_test, pending):
        """A class, its methods, and the classes inside it, which pytest also searches for tests."""
        name = prefix + node.name
        members = [m for m in node.body if isinstance(m, FUNCS)]
        shell = ast.ClassDef(name=node.name, bases=node.bases, keywords=node.keywords, decorator_list=node.decorator_list, type_params=[],
                             body=[m for m in node.body if not isinstance(m, FUNCS + (ast.ClassDef,))])
        ident = self.add(module, node, name, "class", [shell])
        info = self.classes[ident] = {"methods": {}, "bases": node.bases, "module": module, "attrs": {}, "members": members, "body": node.body, "id": ident}
        pending.append((ident, ident, [shell]))
        case = any("TestCase" in ast.dump(b) for b in node.bases)
        is_test = is_test and (node.name.startswith("Test") or case) or case and bool(CASE_FILE.search(module.file))
        for m in members:
            test = is_test and m.name.startswith("test")
            mid = self.add(module, m, "%s.%s" % (name, m.name), "test" if test else "method", [m])
            if info["methods"].setdefault(m.name, mid) != mid:
                # The getter and the setter of a property share a name, and so do overloads.
                self.twins.setdefault(info["methods"][m.name], []).append(mid)
            self.methods.setdefault(m.name, []).append(mid)
            self.returns[mid] = (module, m.returns)
            if any(is_fixture(d) for d in m.decorator_list):
                self.fixtures.setdefault(module.file, {})[fixture_name(m)] = mid
            pending.append((mid, ident, [m]))
            if m.name in ("__init__", "__new__", "__post_init__", "setUp", "setup_method", "__enter__"):
                self.link(ident, mid, m.lineno)
            elif IMPLICIT.match(m.name):
                # Printing, comparing or cleaning up calls these unasked, even when a line elsewhere also names them.
                self.link(ident, mid, m.lineno, False)
            if test:
                self.link(mid, ident, m.lineno)
        for inner in node.body:
            if isinstance(inner, ast.ClassDef):
                inside = self.declare_class(module, inner, name + ".", is_test, pending)
                info["attrs"][inner.name] = ("class", inside)
                # Whoever uses the outer class may be relying on the one inside it.
                self.link(ident, inside, inner.lineno)
        return ident

    def derived_case(self, cls):
        """Projects often put their own class between `TestCase` and the tests. What derives from it holds tests too."""
        file = cls["module"].file
        if not (TEST_FILE.search(file) or CASE_FILE.search(file)) or not self.is_case(cls):
            return
        for name, ident in cls["methods"].items():
            if name.startswith("test") and self.nodes[ident]["kind"] == "method":
                self.nodes[ident]["kind"] = "test"
                self.link(ident, cls["module"].whole, self.nodes[ident]["start"])
                self.link(ident, cls["id"], self.nodes[ident]["start"])

    def is_case(self, cls, seen=()):
        if cls["id"] in seen:
            return False
        for base in cls["bases"]:
            what = Uses(self, cls["module"], None, None).resolve(base)
            if "TestCase" in ast.dump(base) or what and what[0] == "class" and self.is_case(self.classes[what[1]], seen + (cls["id"],)):
                return True
        return False

    def fixture(self, file, name):
        """A fixture as the tests near a file see it: written there, or brought in by an import."""
        own = self.fixtures.get(file, {}).get(name)
        if own or file not in self.modules:
            return own
        what = self.lookup(self.modules[file], name)
        return what[1] if what and what[0] == "node" and what[1] in self.fixed else None

    def find_attrs(self, cls):
        """`self.x = Thing()` anywhere in a class tells us what `self.x` is, and so does `x: Thing` at the top of it, as in a dataclass."""
        top = Uses(self, cls["module"], None, None)
        for n in cls["body"]:
            for t in [n.target] if isinstance(n, ast.AnnAssign) else n.targets if isinstance(n, ast.Assign) else []:
                what = top.annotation(n.annotation) if isinstance(n, ast.AnnAssign) else top.resolve(n.value)
                if isinstance(t, ast.Name) and what and what[0] == "instance":
                    cls["attrs"].setdefault(t.id, what)
        for m in cls["members"]:
            uses = Uses(self, cls["module"], None, cls["id"])
            uses.arguments(m)
            for n in ast.walk(m):
                if isinstance(n, (ast.Assign, ast.AnnAssign)):
                    for t in n.targets if isinstance(n, ast.Assign) else [n.target]:
                        if isinstance(t, ast.Attribute) and isinstance(t.value, ast.Name) and t.value.id == "self":
                            what = uses.annotation(n.annotation) if isinstance(n, ast.AnnAssign) else uses.resolve(n.value)
                            if what and what[0] == "instance":
                                cls["attrs"].setdefault(t.attr, what)

    def member(self, class_id, name, seen=()):
        cls = self.classes.get(class_id)
        if not cls or class_id in seen:
            return None
        if name in cls["methods"]:
            return ("node", cls["methods"][name])
        if name in cls["attrs"]:
            return cls["attrs"][name]
        for base in cls["bases"]:
            what = Uses(self, cls["module"], None, None).resolve(base)
            if what and what[0] == "class":
                found = self.member(what[1], name, seen + (class_id,))
                if found:
                    return found
        return None

    def lookup(self, module, name, depth=0):
        """What a name at the top of a file means, following imports between files."""
        found = module.scope.get(name)
        if found is None:
            for key, value in module.scope.items():
                if key.startswith("*") and depth < 8:
                    found = self.lookup(self.modules[value[1]], name, depth + 1)
                    if found:
                        return found
            return None
        if found[0] != "import":
            return found
        _, base, member = found
        if member is None:
            return ("package", base, module.file)
        file = self.find_module(base, module.file)
        if file and file != module.file and depth < 8:
            inner = self.lookup(self.modules[file], member, depth + 1)
            if inner:
                return inner
        full = "%s.%s" % (base, member) if base else member
        return ("package", full, module.file) if self.find_module(full, module.file) else None


class Uses(ast.NodeVisitor):
    """Walks one node's code, keeping simple guesses about what its variables hold."""

    def __init__(self, reader, module, owner, cls):
        self.r, self.module, self.owner, self.cls = reader, module, owner, cls
        self.local = {}

    def run(self, body):
        for n in body:
            for inner in ast.walk(n):
                if isinstance(inner, (ast.Import, ast.ImportFrom)):
                    self.imported(inner)
        if self.owner == self.module.whole:
            for n in ast.walk(self.module.tree):
                if isinstance(n, (ast.Import, ast.ImportFrom)):
                    self.imported(n)
        for n in body:
            if isinstance(n, FUNCS):
                self.arguments(n)
                self.wanted_fixtures(n)
            self.visit(n)

    def imported(self, node):
        if isinstance(node, ast.Import):
            names = [a.name for a in node.names]
        else:
            base = node.module or ""
            if node.level:
                folder = self.module.file.split("/")[:-1]
                base = ".".join(folder[: len(folder) - node.level + 1] + ([base] if base else []))
            names = [base] + ["%s.%s" % (base, a.name) for a in node.names]
        for name in names:
            file = self.r.find_module(name, self.module.file)
            if file:
                self.r.link(self.owner, self.r.modules[file].whole, node.lineno)

    def arguments(self, func):
        args = func.args.posonlyargs + func.args.args + func.args.kwonlyargs
        for i, a in enumerate(args):
            if i == 0 and self.cls and a.arg in ("self", "cls"):
                self.local[a.arg] = ("instance", self.cls)
            else:
                self.local[a.arg] = self.annotation(a.annotation)

    def wanted_fixtures(self, func):
        """pytest passes fixtures by parameter name, from the same file or a conftest.py above it."""
        if self.r.nodes[self.owner]["kind"] != "test" and not any(is_fixture(d) for d in func.decorator_list):
            return
        places = [self.module.file] + conftests(self.module.file)
        for a in func.args.args + func.args.kwonlyargs:
            for place in places:
                ident = self.r.fixture(place, a.arg)
                if ident and ident != self.owner:
                    self.r.link(self.owner, ident, func.lineno)
                    kind = self.r.returns.get(ident)
                    if kind and kind[1] is not None:
                        self.local[a.arg] = Uses(self.r, kind[0], None, None).annotation(kind[1])
                    break

    def named_fixture(self, text, line):
        """A fixture may also be asked for by its name in text, as in `usefixtures("db")` and `getfixturevalue("db")`."""
        for place in [self.module.file] + conftests(self.module.file):
            ident = self.r.fixture(place, text)
            if ident:
                self.r.link(self.owner, ident, line, False)
                return

    def annotation(self, node):
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            try:
                node = ast.parse(node.value, mode="eval").body
            except SyntaxError:
                return None
        if isinstance(node, ast.Subscript) and isinstance(node.value, (ast.Name, ast.Attribute)):
            name = node.value.id if isinstance(node.value, ast.Name) else node.value.attr
            if name in ("Optional", "Annotated", "Iterator", "Generator"):
                inner = node.slice
                inner = getattr(inner, "value", inner) if type(inner).__name__ == "Index" else inner
                return self.annotation(inner.elts[0] if isinstance(inner, ast.Tuple) else inner)
        if isinstance(node, ast.BinOp):
            return self.annotation(node.left) or self.annotation(node.right)
        what = self.resolve(node) if node is not None else None
        return ("instance", what[1]) if what and what[0] == "class" else None

    def resolve(self, node):
        if isinstance(node, ast.Name):
            return self.local[node.id] if node.id in self.local else self.r.lookup(self.module, node.id)
        if isinstance(node, ast.Await):
            return self.resolve(node.value)
        if isinstance(node, ast.Call):
            what = self.resolve(node.func)
            if isinstance(node.func, ast.Name) and node.func.id == "super" and self.cls:
                for base in self.r.classes[self.cls]["bases"]:
                    parent = self.resolve(base)
                    if parent and parent[0] == "class":
                        return ("instance", parent[1])
            if what and what[0] == "class":
                return ("instance", what[1])
            if what and what[0] == "node" and what[1] in self.r.returns:
                module, returns = self.r.returns[what[1]]
                # `reader = reader()` says that a name is made from itself, and two names may be made from each other.
                if returns is None or what[1] in self.r.asking:
                    return None
                self.r.asking.add(what[1])
                try:
                    return Uses(self.r, module, None, None).annotation(returns)
                finally:
                    self.r.asking.discard(what[1])
            return None
        if isinstance(node, ast.Attribute):
            base = self.resolve(node.value)
            if base and base[0] == "package":
                file = self.r.find_module(base[1], base[2])
                found = self.r.lookup(self.r.modules[file], node.attr) if file else None
                full = "%s.%s" % (base[1], node.attr)
                return found or (("package", full, base[2]) if self.r.find_module(full, base[2]) else None)
            if base and base[0] == "node" and base[1] in self.r.returns and self.r.nodes[base[1]]["kind"] == "value":
                ident = base[1]
                module, made = self.r.returns[ident]
                inner, base = Uses(self.r, module, None, None), None
                if ident not in self.r.asking:
                    self.r.asking.add(ident)
                    try:
                        base = inner.resolve(made) if isinstance(made, ast.Call) else inner.annotation(made)
                    finally:
                        self.r.asking.discard(ident)
            if base and base[0] in ("class", "instance"):
                return self.r.member(base[1], node.attr)
        return None

    def note(self, node):
        what = self.resolve(node)
        if what and what[0] in ("node", "class") and self.owner:
            self.r.link(self.owner, what[1], node.lineno)
            for other in self.r.twins.get(what[1], []):
                self.r.link(self.owner, other, node.lineno, False)
        return what

    def visit_Name(self, node):
        if isinstance(node.ctx, ast.Load):
            self.note(node)

    def visit_Constant(self, node):
        """Code is sometimes loaded by a name in text, such as "package.plugin" or "scripts/run.py"."""
        text = node.value
        if not isinstance(text, str) or len(text) > 200 or self.owner is None:
            return
        if text.isidentifier():
            self.named_fixture(text, node.lineno)
        elif re.search(r"[\w-]\.(py|go|html|[cm]?[jt]sx?)$", text) and " " not in text:
            self.r.mentions.append({"from": self.owner, "text": text, "line": node.lineno})
        elif re.match(r"^[A-Za-z_]\w*(\.\w+)+$", text):
            file = self.r.find_module(text, self.module.file)
            if file:
                self.r.link(self.owner, self.r.modules[file].whole, node.lineno, False)

    def visit_Attribute(self, node):
        self.note(node)
        self.visit(node.value)

    def visit_Call(self, node):
        f = node.func
        if isinstance(f, ast.Attribute) and self.resolve(f) is None and not f.attr.startswith("__"):
            base = self.resolve(f.value)
            outside = isinstance(f.value, ast.Name) and f.value.id in self.module.scope and base is None
            guesses = self.r.methods.get(f.attr, [])
            if not outside and base is None and 0 < len(guesses) <= MAX_GUESSES:
                for g in guesses:
                    self.r.link(self.owner, g, node.lineno, False)
        self.generic_visit(node)

    def visit_Assign(self, node):
        self.generic_visit(node)
        what = self.resolve(node.value)
        for t in node.targets:
            if isinstance(t, ast.Name):
                self.local[t.id] = what if what and what[0] == "instance" else None

    def visit_AnnAssign(self, node):
        self.generic_visit(node)
        if isinstance(node.target, ast.Name):
            self.local[node.target.id] = self.annotation(node.annotation)

    def visit_With(self, node):
        for item in node.items:
            self.visit(item.context_expr)
            if isinstance(item.optional_vars, ast.Name):
                what = self.resolve(item.context_expr)
                self.local[item.optional_vars.id] = what if what and what[0] == "instance" else None
        for n in node.body:
            self.visit(n)

    visit_AsyncWith = visit_With


def flatten(body):
    """Top level statements, looking inside `if` and `try` blocks, where imports and fallbacks often live, and other blocks that define something."""
    for node in body:
        if isinstance(node, ast.If) and not is_main(node):
            yield head(node.test)
            yield from flatten(node.body)
            yield from flatten(node.orelse)
        elif isinstance(node, ast.Try):
            yield from flatten(node.body)
            for h in node.handlers:
                if h.type:
                    yield head(h.type)
                yield from flatten(h.body)
            yield from flatten(node.orelse)
            yield from flatten(node.finalbody)
        elif isinstance(node, (ast.With, ast.For, ast.While)) and any(isinstance(n, FUNCS + (ast.ClassDef,)) for n in node.body):
            # Only worth opening for the functions in it. Without any, the block is code of the file like any other.
            for value in [i.context_expr for i in node.items] if isinstance(node, ast.With) else [node.iter if isinstance(node, ast.For) else node.test]:
                yield head(value)
            yield from flatten(node.body)
            yield from flatten(getattr(node, "orelse", []))
        else:
            yield node


def brought(body):
    """What the imports at the top of a file bring in: the name of the module, and the name it gets here."""
    for node in flatten(body):
        if isinstance(node, ast.Import):
            yield from ((a.name, a.asname or a.name.split(".")[0]) for a in node.names)
        elif isinstance(node, ast.ImportFrom):
            base = "." * node.level + (node.module or "")
            yield from ((base, "*") if a.name == "*" else ("%s.%s" % (base, a.name), a.asname or a.name) for a in node.names)


def head(value):
    """What a block tests or opens before its body runs, as a statement of its own. It belongs to the file."""
    return ast.copy_location(ast.Expr(value=value), value)


def is_main(node):
    return "__main__" in ast.dump(node.test)


def conftests(file):
    """Where pytest looks for shared fixtures and hooks: a conftest.py beside the file and in every folder above it."""
    folder = file.split("/")[:-1]
    return ["/".join(folder[:i] + ["conftest.py"]) for i in range(len(folder), -1, -1)]


def fixture_name(func):
    """A fixture goes by its function's name, unless it is given another with `name=`."""
    for d in func.decorator_list:
        for k in d.keywords if isinstance(d, ast.Call) and is_fixture(d) else []:
            if k.arg == "name" and isinstance(k.value, ast.Constant):
                return k.value.value
    return func.name


def on_request(func):
    """Whether a fixture runs only for the tests that name it. An automatic one runs for every test near it."""
    return not any(k.arg == "autouse" for d in func.decorator_list if isinstance(d, ast.Call) and is_fixture(d) for k in d.keywords)


def is_fixture(node):
    node = node.func if isinstance(node, ast.Call) else node
    return (node.attr if isinstance(node, ast.Attribute) else getattr(node, "id", "")) == "fixture"


def is_doc(node):
    return isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str)


def strip_doc(node):
    body = getattr(node, "body", None)
    if isinstance(node, FUNCS + (ast.ClassDef,)) and body and is_doc(body[0]):
        fields = {f: getattr(node, f, []) for f in node._fields}
        fields["body"] = body[1:]
        return type(node)(**fields)
    return node


def main():
    ask = json.load(sys.stdin)
    reader = Reader(ask["root"], ask["files"])
    json.dump({"nodes": list(reader.nodes.values()), "edges": list(reader.edges.values()), "warnings": reader.warnings, "mentions": reader.mentions}, sys.stdout)
    sys.stdout.flush()
    done.append(True)


if __name__ == "__main__":
    # A sum of a thousand parts, as in generated tables, is a thousand levels deep. Only a thread of its own can have room for that.
    done = []
    sys.setrecursionlimit(100000)
    threading.stack_size(512 * 1024 * 1024)
    thread = threading.Thread(target=main)
    thread.start()
    thread.join()
    sys.exit(0 if done else 1)
