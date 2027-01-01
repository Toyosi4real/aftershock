// Command extract reads Go files with the standard parser and type checker and prints nodes and edges as JSON.
//
// Input on stdin: {"root": "/path", "files": ["a.go", ...]}. The code is parsed, never built or run.
package main

import (
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/scanner"
	"go/token"
	"go/types"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

type node struct {
	ID    string `json:"id"`
	File  string `json:"file"`
	Name  string `json:"name"`
	Kind  string `json:"kind"`
	Start int    `json:"start"`
	End   int    `json:"end"`
	Hash  string `json:"hash"`
}

type edge struct {
	From string `json:"from"`
	To   string `json:"to"`
	Line int    `json:"line"`
	Sure bool   `json:"sure"`
}

type unit struct {
	name  string // path of the file from the root
	ast   *ast.File
	src   []byte
	whole string // id of the node for the file itself
}

type pack struct {
	path  string
	units []*unit
	types *types.Package
	info  *types.Info
	busy  bool
}

type reader struct {
	root     string
	fset     *token.FileSet
	nodes    map[string]*node
	edges    map[[2]string]*edge
	warnings []string
	packs    map[string]*pack
	owner    map[types.Object]string
	named    map[*ast.Ident]string     // the node each declaration was given, by its name in the code
	twins    map[types.Object][]string // other declarations of the same name, as in files for other systems
	fakes    map[string]*types.Package
	unnamed  []unnamed
}

// unnamed is an interface written where it is used, as in `func Run(d interface{ Do() })`, and the code it is written in.
type unnamed struct {
	face *types.Interface
	in   string
}

var testName = regexp.MustCompile(`^(Test|Fuzz|Benchmark|Example)([^a-z]|$)`)

// outside lists methods the standard library calls through interfaces of its own, by how many values each takes and gives back.
// Printing a value calls String and sorting it calls Less, though no line of the project says so.
var outside = map[string][2]int{
	"String": {0, 1}, "GoString": {0, 1}, "Error": {0, 1}, "Format": {2, 0}, "Unwrap": {0, 1}, "Is": {1, 1}, "As": {1, 1},
	"MarshalJSON": {0, 2}, "UnmarshalJSON": {1, 1}, "MarshalText": {0, 2}, "UnmarshalText": {1, 1}, "MarshalBinary": {0, 2}, "UnmarshalBinary": {1, 1},
	"Read": {1, 2}, "Write": {1, 2}, "Close": {0, 1}, "Seek": {2, 2}, "ReadAt": {2, 2}, "WriteAt": {2, 2}, "ReadFrom": {1, 2}, "WriteTo": {1, 2},
	"ServeHTTP": {2, 0}, "RoundTrip": {1, 2}, "Flush": {0, 0}, "Len": {0, 1}, "Less": {2, 1}, "Swap": {2, 0}, "Push": {1, 0}, "Pop": {0, 1},
	"Scan": {1, 1}, "Value": {0, 2}, "Set": {1, 1},
}

func main() {
	var ask struct {
		Root  string
		Files []string
	}
	if err := json.NewDecoder(os.Stdin).Decode(&ask); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	r := &reader{root: ask.Root, fset: token.NewFileSet(), nodes: map[string]*node{}, edges: map[[2]string]*edge{}, packs: map[string]*pack{}, owner: map[types.Object]string{}, named: map[*ast.Ident]string{}, twins: map[types.Object][]string{}, fakes: map[string]*types.Package{}}
	r.load(ask.Files)
	order := make([]string, 0, len(r.packs))
	for p := range r.packs {
		order = append(order, p)
	}
	sort.Strings(order)
	for _, p := range order {
		r.check(r.packs[p])
	}
	for _, p := range order {
		r.declare(r.packs[p])
	}
	for _, p := range order {
		r.uses(r.packs[p])
	}
	r.implementations(order)
	out := struct {
		Nodes    []*node  `json:"nodes"`
		Edges    []*edge  `json:"edges"`
		Warnings []string `json:"warnings"`
	}{[]*node{}, []*edge{}, append([]string{}, r.warnings...)}
	for _, n := range r.nodes {
		out.Nodes = append(out.Nodes, n)
	}
	for _, e := range r.edges {
		out.Edges = append(out.Edges, e)
	}
	sort.Slice(out.Nodes, func(i, j int) bool { return out.Nodes[i].ID < out.Nodes[j].ID })
	sort.Slice(out.Edges, func(i, j int) bool {
		a, b := out.Edges[i], out.Edges[j]
		return a.From < b.From || a.From == b.From && a.To < b.To
	})
	if err := json.NewEncoder(os.Stdout).Encode(out); err != nil {
		os.Exit(1)
	}
}

// load parses every file and groups them into packages by import path.
func (r *reader) load(files []string) {
	modules := map[string]string{} // folder to module path
	var module func(dir string) (string, string)
	module = func(dir string) (string, string) {
		if name, ok := modules[dir]; ok && name != "" {
			return dir, name
		} else if !ok {
			modules[dir] = ""
			if b, err := os.ReadFile(filepath.Join(r.root, dir, "go.mod")); err == nil {
				for _, line := range strings.Split(string(b), "\n") {
					if f := strings.Fields(line); len(f) > 1 && f[0] == "module" {
						modules[dir] = strings.Trim(f[1], `"`)
						return dir, modules[dir]
					}
				}
			}
		}
		if dir == "." {
			return ".", "local"
		}
		return module(path.Dir(dir))
	}
	type parsed struct {
		u *unit
		p string
	}
	var all []parsed
	library := map[string]bool{}
	for _, name := range files {
		src, err := os.ReadFile(filepath.Join(r.root, name))
		if err != nil {
			continue
		}
		f, err := parser.ParseFile(r.fset, name, src, parser.SkipObjectResolution|parser.ParseComments)
		if err != nil {
			r.warnings = append(r.warnings, fmt.Sprintf("%s could not be read: %v", name, err))
			continue
		}
		dir := path.Dir(name)
		base, mod := module(dir)
		p := mod
		if rel, _ := filepath.Rel(base, dir); rel != "." {
			p = path.Join(mod, filepath.ToSlash(rel))
		}
		if strings.HasSuffix(f.Name.Name, "_test") {
			p += " test"
		}
		library[p] = library[p] || f.Name.Name != "main"
		all = append(all, parsed{&unit{name: name, ast: f, src: src}, p})
	}
	for _, f := range all {
		p := f.p
		// A folder may hold a small program beside its package, such as a generator marked "//go:build ignore".
		// Read as one, the checker would take the first file's word for the name and drop every file that says otherwise.
		if f.u.ast.Name.Name == "main" && library[p] {
			p += " main"
		}
		if r.packs[p] == nil {
			r.packs[p] = &pack{path: p}
		}
		r.packs[p].units = append(r.packs[p].units, f.u)
	}
}

// Import finds packages in this repository. Anything else becomes an empty stand-in, so nothing is downloaded or built.
func (r *reader) Import(p string) (*types.Package, error) {
	if own := r.packs[p]; own != nil && !own.busy {
		r.check(own)
		return own.types, nil
	}
	if r.fakes[p] == nil {
		r.fakes[p] = types.NewPackage(p, path.Base(p))
		r.fakes[p].MarkComplete()
	}
	return r.fakes[p], nil
}

func (r *reader) check(p *pack) {
	if p.types != nil {
		return
	}
	p.busy = true
	p.info = &types.Info{Types: map[ast.Expr]types.TypeAndValue{}, Uses: map[*ast.Ident]types.Object{}, Defs: map[*ast.Ident]types.Object{}, Implicits: map[ast.Node]types.Object{}}
	conf := types.Config{Importer: r, Error: func(error) {}, FakeImportC: true, IgnoreFuncBodies: false}
	files := make([]*ast.File, len(p.units))
	for i, u := range p.units {
		files[i] = u.ast
	}
	// Errors are expected, because outside packages are stand-ins. What could be resolved still is.
	p.types, _ = conf.Check(p.path, r.fset, files, p.info)
	p.busy = false
}

func (r *reader) add(u *unit, name, kind string, at ast.Node, own string) string {
	id := u.name + "#" + name
	for n := 2; r.nodes[id] != nil; n++ {
		id = fmt.Sprintf("%s#%s~%d", u.name, name, n)
	}
	sum := sha1.Sum([]byte(own))
	r.nodes[id] = &node{id, u.name, name, kind, r.fset.Position(at.Pos()).Line, r.fset.Position(at.End()).Line, hex.EncodeToString(sum[:])[:16]}
	return id
}

func (r *reader) link(from, to string, pos token.Pos, sure bool) {
	if from == to || from == "" || to == "" {
		return
	}
	key := [2]string{from, to}
	if old := r.edges[key]; old == nil || sure && !old.Sure {
		r.edges[key] = &edge{from, to, r.fset.Position(pos).Line, sure}
	}
}

// words returns code without comments or layout, plus the full path of every imported package it names.
func (r *reader) words(u *unit, n ast.Node) string {
	file := r.fset.File(n.Pos())
	src := u.src[file.Offset(n.Pos()):file.Offset(n.End())]
	imports := map[string]string{}
	for _, i := range u.ast.Imports {
		full := strings.Trim(i.Path.Value, `"`)
		name := path.Base(full)
		if i.Name != nil {
			name = i.Name.Name
		}
		imports[name] = full
	}
	var s scanner.Scanner
	s.Init(token.NewFileSet().AddFile("", -1, len(src)), src, nil, 0)
	var out strings.Builder
	for {
		_, tok, lit := s.Scan()
		if tok == token.EOF {
			return out.String()
		}
		if tok == token.SEMICOLON {
			continue
		}
		out.WriteString(tok.String() + " " + lit + " " + imports[lit] + "\n")
	}
}

var output = regexp.MustCompile(`(?i)^\s*(unordered )?output:`)

// printed returns the comment at the end of an example that says what it prints.
func printed(u *unit, d *ast.FuncDecl) string {
	for i := len(u.ast.Comments) - 1; i >= 0 && d.Body != nil; i-- {
		if c := u.ast.Comments[i]; c.Pos() > d.Body.Lbrace && c.End() <= d.Body.Rbrace {
			if text := c.Text(); output.MatchString(text) {
				return text
			}
			break
		}
	}
	return ""
}

// orders returns the lines of a comment that tell the compiler what to do, such as "//go:embed page.html" and "//go:build linux".
func orders(c *ast.CommentGroup) []string {
	var out []string
	if c != nil {
		for _, line := range c.List {
			if strings.HasPrefix(line.Text, "//go:") && !strings.HasPrefix(line.Text, "//go:generate") {
				out = append(out, line.Text)
			}
		}
	}
	return out
}

func (r *reader) declare(p *pack) {
	for _, u := range p.units {
		var loose []string
		isTest := strings.HasSuffix(u.name, "_test.go")
		for _, c := range u.ast.Comments {
			if c.Pos() < u.ast.Package {
				loose = append(loose, orders(c)...)
			}
		}
		for _, i := range u.ast.Imports {
			// Nothing else names a package that is imported only for what it does when it loads, such as a database driver.
			if i.Name != nil && i.Name.Name == "_" {
				loose = append(loose, "import "+i.Path.Value)
			}
		}
		for _, d := range u.ast.Decls {
			switch d := d.(type) {
			case *ast.FuncDecl:
				name, kind := d.Name.Name, "function"
				if d.Recv != nil && len(d.Recv.List) > 0 {
					name, kind = receiver(d.Recv.List[0].Type)+"."+name, "method"
				} else if isTest && testName.MatchString(name) && name != "TestMain" {
					// TestMain is not a test. It is what runs the others.
					kind = "test"
				}
				own := r.words(u, d)
				if kind == "test" && strings.HasPrefix(name, "Example") {
					// What an example should print is written in a comment, and without one it is built but never run.
					if want := printed(u, d); want == "" {
						kind = "function"
					} else {
						own += want
					}
				}
				id := r.add(u, name, kind, d, own)
				r.own(p, d.Name, id)
				if d.Name.Name != "init" && d.Name.Name != "_" {
					r.twin(p, d, id)
				}
			case *ast.GenDecl:
				for _, s := range d.Specs {
					switch s := s.(type) {
					case *ast.TypeSpec:
						id := r.add(u, s.Name.Name, "type", s, r.words(u, s))
						r.own(p, s.Name, id)
						r.twin(p, s, id)
						r.members(p, u, s, id)
					case *ast.ValueSpec:
						names := make([]string, len(s.Names))
						for i, n := range s.Names {
							names[i] = n.Name
						}
						if names[0] == "_" {
							loose = append(loose, r.words(u, s))
							continue
						}
						// Constants in a group can depend on their position, so the group's code counts.
						own := strings.Join(append(append(orders(d.Doc), orders(s.Doc)...), r.words(u, s)), "\n")
						if d.Tok == token.CONST && len(s.Values) == 0 {
							own = r.words(u, d)
						}
						id := r.add(u, strings.Join(names, ", "), "value", s, own)
						for _, n := range s.Names {
							r.own(p, n, id)
						}
						r.twin(p, s, id)
					}
				}
			}
		}
		u.whole = r.add(u, "(file)", "file", u.ast, strings.Join(loose, "\n"))
		r.nodes[u.whole].Start = 1
	}
}

// twin notes that a declaration is not the one the checker settled on for its name. A package often has the same function once
// for each system, in files such as open_linux.go and open_windows.go, and whoever calls it may get any of them.
func (r *reader) twin(p *pack, d ast.Node, id string) {
	scope := p.types.Scope()
	var names []*ast.Ident
	switch d := d.(type) {
	case *ast.FuncDecl:
		if d.Recv != nil && len(d.Recv.List) > 0 {
			if t := scope.Lookup(receiver(d.Recv.List[0].Type)); t != nil {
				if chosen, _, _ := types.LookupFieldOrMethod(t.Type(), true, p.types, d.Name.Name); chosen != nil && chosen != p.info.Defs[d.Name] {
					r.twins[chosen] = append(r.twins[chosen], id)
				}
			}
			return
		}
		names = []*ast.Ident{d.Name}
	case *ast.TypeSpec:
		names = []*ast.Ident{d.Name}
	case *ast.ValueSpec:
		names = d.Names
	}
	for _, n := range names {
		if chosen := scope.Lookup(n.Name); chosen != nil && chosen != p.info.Defs[n] {
			r.twins[chosen] = append(r.twins[chosen], id)
		}
	}
}

func (r *reader) own(p *pack, name *ast.Ident, id string) {
	r.named[name] = id
	if o := p.info.Defs[name]; o != nil {
		r.owner[o] = id
	}
}

// members ties struct fields to their type, and gives interface methods nodes of their own.
func (r *reader) members(p *pack, u *unit, s *ast.TypeSpec, id string) {
	ast.Inspect(s.Type, func(n ast.Node) bool {
		switch n := n.(type) {
		case *ast.StructType:
			for _, f := range n.Fields.List {
				for _, name := range f.Names {
					r.own(p, name, id)
				}
			}
		case *ast.InterfaceType:
			for _, f := range n.Methods.List {
				for _, name := range f.Names {
					r.own(p, name, r.add(u, s.Name.Name+"."+name.Name, "method", f, r.words(u, f)))
				}
			}
		}
		return true
	})
}

func receiver(e ast.Expr) string {
	for {
		switch t := e.(type) {
		case *ast.StarExpr:
			e = t.X
		case *ast.IndexExpr:
			e = t.X
		case *ast.IndexListExpr:
			e = t.X
		case *ast.Ident:
			return t.Name
		default:
			return "?"
		}
	}
}

func (r *reader) uses(p *pack) {
	for i, u := range p.units {
		for _, s := range u.ast.Imports {
			if other := r.packs[strings.Trim(s.Path.Value, `"`)]; other != nil {
				for _, o := range other.units {
					if !strings.HasSuffix(o.name, "_test.go") {
						r.link(u.whole, o.whole, s.Pos(), true)
					}
				}
			}
		}
		for j, o := range p.units {
			if i != j && (strings.HasSuffix(u.name, "_test.go") || !strings.HasSuffix(o.name, "_test.go")) {
				r.link(u.whole, o.whole, u.ast.Pos(), true)
			}
		}
		for _, d := range u.ast.Decls {
			switch d := d.(type) {
			case *ast.FuncDecl:
				id := r.named[d.Name]
				if f, ok := p.info.Defs[d.Name].(*types.Func); ok && d.Recv != nil && len(d.Recv.List) > 0 {
					sig := f.Type().(*types.Signature)
					if n, ok := outside[d.Name.Name]; ok && n == [2]int{sig.Params().Len(), sig.Results().Len()} {
						// Whoever holds the type may hand it to the library, even when the method is also called by name.
						r.link(r.owner[p.types.Scope().Lookup(receiver(d.Recv.List[0].Type))], id, d.Pos(), false)
					}
				}
				if d.Name.Name == "init" && d.Recv == nil || d.Name.Name == "TestMain" {
					r.link(u.whole, id, d.Pos(), true)
				}
				if n := r.nodes[id]; n != nil && n.Kind == "test" {
					r.link(id, u.whole, d.Pos(), true)
				}
				r.walk(p, d, id)
			case *ast.GenDecl:
				for _, s := range d.Specs {
					switch s := s.(type) {
					case *ast.TypeSpec:
						r.walk(p, s, r.named[s.Name])
					case *ast.ValueSpec:
						id := r.named[s.Names[0]]
						if id == "" {
							id = u.whole
						}
						r.walk(p, s, id)
						// A value worked out while the package loads can stop every test in it.
						ast.Inspect(s, func(n ast.Node) bool {
							if _, ok := n.(*ast.CallExpr); ok && d.Tok == token.VAR {
								r.link(u.whole, id, s.Pos(), false)
							}
							_, inner := n.(*ast.FuncLit)
							return !inner
						})
					}
				}
			}
		}
	}
}

func (r *reader) walk(p *pack, n ast.Node, from string) {
	ast.Inspect(n, func(n ast.Node) bool {
		if id, ok := n.(*ast.Ident); ok {
			used := origin(p.info.Uses[id])
			r.link(from, r.owner[used], id.Pos(), true)
			for _, other := range r.twins[used] {
				r.link(from, other, id.Pos(), false)
			}
		}
		if i, ok := n.(*ast.InterfaceType); ok {
			if face, ok := p.info.Types[i].Type.(*types.Interface); ok {
				r.unnamed = append(r.unnamed, unnamed{face, from})
			}
		}
		return true
	})
}

// origin turns a generic function, method or field with its types filled in back into the one that was declared.
func origin(o types.Object) types.Object {
	switch o := o.(type) {
	case *types.Func:
		return o.Origin()
	case *types.Var:
		return o.Origin()
	}
	return o
}

// implementations adds a possible step from each interface method to every method that could be behind it.
func (r *reader) implementations(order []string) {
	var faces, named []*types.TypeName
	for _, p := range order {
		if r.packs[p].types == nil {
			continue
		}
		scope := r.packs[p].types.Scope()
		for _, name := range scope.Names() {
			if t, ok := scope.Lookup(name).(*types.TypeName); ok && !t.IsAlias() {
				if types.IsInterface(t.Type()) {
					faces = append(faces, t)
				} else {
					named = append(named, t)
				}
			}
		}
	}
	all := r.unnamed
	for _, f := range faces {
		if face, ok := f.Type().Underlying().(*types.Interface); ok {
			all = append(all, unnamed{face, ""})
		}
	}
	// Method sets are worked out once, and only the types that have an interface's rarest method are compared with it in full.
	having := map[string][]*types.MethodSet{}
	for _, t := range named {
		set := types.NewMethodSet(types.NewPointer(t.Type()))
		for i := 0; i < set.Len(); i++ {
			name := set.At(i).Obj().Name()
			having[name] = append(having[name], set)
		}
	}
	for _, f := range all {
		face := f.face
		if face.NumMethods() == 0 {
			continue
		}
		rarest := having[face.Method(0).Name()]
		for i := 1; i < face.NumMethods(); i++ {
			if sets := having[face.Method(i).Name()]; len(sets) < len(rarest) {
				rarest = sets
			}
		}
		for _, set := range rarest {
			for i := 0; i < face.NumMethods(); i++ {
				if own := set.Lookup(face.Method(i).Pkg(), face.Method(i).Name()); own == nil || !alike(own.Type(), face.Method(i).Type()) {
					set = nil
					break
				}
			}
			for i := 0; set != nil && i < face.NumMethods(); i++ {
				m := face.Method(i)
				from := r.owner[m]
				if from == "" {
					// The methods have no place of their own, so whatever the interface is written in stands for them.
					from = f.in
				}
				own := set.Lookup(m.Pkg(), m.Name()).Obj()
				r.link(from, r.owner[origin(own)], own.Pos(), false)
			}
		}
	}
}

// alike says whether two methods could have the same signature. Types from outside packages are unknown here, so only what
// is certain to differ counts: how many values go in and out, and plain types such as int and string.
func alike(a, b types.Type) bool {
	x, y := a.(*types.Signature), b.(*types.Signature)
	same := func(a, b *types.Tuple) bool {
		if a.Len() != b.Len() {
			return false
		}
		for i := 0; i < a.Len(); i++ {
			p, one := a.At(i).Type().(*types.Basic)
			q, two := b.At(i).Type().(*types.Basic)
			if one && two && p.Kind() != q.Kind() && p.Kind() != types.Invalid && q.Kind() != types.Invalid {
				return false
			}
		}
		return true
	}
	return x.Variadic() == y.Variadic() && same(x.Params(), y.Params()) && same(x.Results(), y.Results())
}
