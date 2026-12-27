# Aftershock

You changed one function. What else could break, and which tests would tell you? Aftershock answers before you run anything, for TypeScript, JavaScript, Python and Go.

![A map of what two edits could break, one in Python and one in Go: the edits sit at the centre, with code and tests on rings by how many steps away they are](docs/map.jpg)

- **The change is the epicentre.** Each ring is one step further away: code that uses it, then code that uses that. Triangles are tests.
- **Only the tests that matter.** You get the exact command to run them.
- **Blind spots.** Changed code that no test reaches is called out first.
- **What if?** Pick any function before you touch it and see where a mistake would travel.
- **Made for coding agents too.** An agent can ask the same questions over MCP before and after it edits.

Select any point to see how the change gets there, line by line.

![The route from Store.update to Engine.addTask in three steps, with the line that uses it highlighted](docs/route.jpg)

## Does it pick the right tests?

To find out, [a script](experiment/break.ts) breaks one real function at a time, runs every test, and compares the tests that failed with the ones Aftershock picked beforehand. It did this in four of my own projects, with up to 40 functions for each language:

| Code | Language | Functions broken | Failing tests predicted | Tests picked |
|---|---|---|---|---|
| Tapedeck | Go | 32 | 171 of 171 | 66% |
| Tapedeck | Python | 16 | 75 of 78 | 95% |
| Tapedeck | TypeScript | 21 | 60 of 60 | 30% |
| Switchyard | TypeScript | 28 | 370 of 370 | 70% |
| PatchBench | TypeScript | 15 | 36 of 36 | 9% |
| Aftershock | TypeScript | 29 | 240 of 240 | 80% |

Across all of them it predicted **952 of 955** failures while picking 54% of the tests. It saves most when tests are small and separate, and least when most tests start the whole app. The table counts only functions whose break made a test fail. Another 69 broke without any test noticing. PatchBench's 132 task tests are left out, because they are meant to fail until a model solves the task.

The three misses share one cause: the Python tests that use `Session.url` build their code as text while they run, which Aftershock cannot follow.

I also improved Aftershock's rules using these projects, so expect more misses in code it has never seen.

## Start

You need Node 24 or newer and Git. Python 3.9+ and Go are only needed for projects that use them.

```bash
git clone https://github.com/Toyosi4real/aftershock && cd aftershock && npm install
npm start -- --repo ~/code/my-project
```

Then open http://localhost:4242. The map follows your files as you save them.

In a terminal:

```bash
node src/cli.ts check --repo ~/code/my-project              # uncommitted changes
node src/cli.ts check --base main --strict                  # a branch; exits with 1 if changed code has no test
node src/cli.ts what-if Store.update                        # an imagined change
node src/cli.ts what-if Store.update Store.remove           # several at once
node src/cli.ts check --json                                # the full report, for scripts
```

`check` and `what-if` exit with 2 when something goes wrong, such as a name that matches nothing. If port 4242 is taken, start the map on another with `npm start -- --repo ~/code/my-project --port 4300`.

For Claude Code:

```bash
claude mcp add aftershock -- node /path/to/aftershock/src/cli.ts mcp --repo /path/to/my-project
```

This adds three read-only tools: `check_changes`, `what_if` and `find_code`.

## How it works

1. **Each language is read by its own parser.** TypeScript's type checker, Python's `ast` module and Go's `go/types` all report the same simple facts: what exists, and what uses what. Your code is never run.
2. **Two versions are compared by meaning.** Each function is hashed without comments or layout, so reformatting a file or moving code around in it is not a change. Pointing an import somewhere else is.
3. **The change is followed outwards** through calls, types, inheritance, interfaces, pytest fixtures and code that runs when a file loads.
4. **Doubt is shown.** A step through an interface, a matching name or a script started by its path is marked as possible, and drawn as a dashed line.

It works offline, listens only on your own computer and never writes to your project.

## Limits

- It cannot see through network calls, generated code or names built while the program runs. Run every test before you release.
- Changed settings, styles and data files are listed, not traced.
- JavaScript tests are run by file. Python and Go tests are run by name.
- Python has no required types, so it follows fewer method calls there than in TypeScript or Go.

## Work on it

`npm run check` runs the type check, the tests and the build. The interface is in `web`, the language readers are in `src/typescript.ts` and `extractors`.
