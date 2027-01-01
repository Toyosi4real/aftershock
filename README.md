# Aftershock

You changed one function. What else could break, and which tests would tell you? Aftershock answers before you run anything, for TypeScript, JavaScript, Python and Go.

![A map of what two edits could break, one in Python and one in Go: the edits sit at the centre, with code and tests on rings by how many steps away they are](docs/map.jpg)

- **The change is the epicentre.** Each ring is one step further away: code that uses it, then code that uses that. Triangles are tests.
- **Only the tests that matter.** You get the exact command to run them.
- **Blind spots.** Changed code that no test reaches is called out first.
- **What if?** Pick any function before you touch it and see where a mistake would travel.
- **Fault lines.** Before anyone changes anything, a ranked list of where a change would be most dangerous, with the reasons shown.
- **Made for coding agents too.** An agent can ask the same questions over MCP before and after it edits.

Select any point to see how the change gets there, line by line.

![The route from Store.update to Engine.addTask in three steps, with the line that uses it highlighted](docs/route.jpg)

## Does it pick the right tests?

To find out, [a script](experiment/break.ts) breaks one real function at a time, runs every test, and compares the tests that failed with the ones Aftershock picked beforehand. It did this in four of my own projects, with up to 40 functions for each language:

| Code | Language | Functions broken | Failing tests predicted | Tests picked |
|---|---|---|---|---|
| Tapedeck | Go | 33 | 534 of 534 | 58% |
| Tapedeck | Python | 23 | 218 of 229 | 88% |
| Tapedeck | TypeScript | 21 | 101 of 101 | 21% |
| Switchyard | TypeScript | 33 | 642 of 642 | 38% |
| PatchBench | TypeScript | 23 | 155 of 155 | 12% |
| Aftershock | TypeScript | 31 | 658 of 658 | 69% |

Across all of them it predicted **2,308 of 2,319** failures while picking 44% of the tests. It saves most when tests are small and separate, and least when most tests start the whole app. The table counts only functions whose break made a test fail. Another 47 broke without any test noticing, and 12 were skipped because the script could not break them cleanly. PatchBench's 132 task tests are left out, because they are meant to fail until a model solves the task.

The 11 misses share one cause: Tapedeck's Python plugin tests build their code as text while they run, which Aftershock cannot follow.

I also improved Aftershock's rules using these projects. An earlier run of this script missed 22 more failures in PatchBench and Switchyard, and the rules that catch them were written after seeing them. So expect more misses in code it has never seen.

## Fault lines

Some code is risky to touch before you have touched it: a lot rests on it, no test is near it, and it keeps changing. `fault-lines` ranks every function, method, class and constant by those three things. This is the top of the list for Tapedeck:

```
Fault lines in tapedeck: the 3 most dangerous of 303 pieces of code to change.
score = (60% reach + 40% churn) × exposure, from 0 to 100. A rule of thumb for where to be careful, not a forecast of bugs.
Churn is read from 26 commits over 3 days.

  1.  60  ms  packages/dashboard/src/format.ts:3
          written 3 days ago and changed once since, 11 places depend on it, no test reaches it
          reach 0.70 (11 places, 0 tests)  churn 0.45 (2 changes, 2 in 90 days)  exposure 1.00 (no test)

  2.  51  FAULT_NAMES  packages/client/src/faults.ts:89
          written less than a day ago and not changed since, 9 places depend on it, no test reaches it
          reach 0.65 (9 places, 0 tests)  churn 0.29 (1 change, 1 in 90 days)  exposure 1.00 (no test)

  3.  50  ErrName  proxy/internal/tape/tape.go:138
          written 3 days ago and not changed since, 34 places depend on it, a test may reach it, 3 steps away
          reach 1.00 (34 places, 34 tests)  churn 0.28 (1 change, 1 in 90 days)  exposure 0.70 (possible test 3 steps away)
```

The score is never shown without its parts, and you can work it out again from them:

- **Reach** is how much other code depends on it, the same count `what-if` gives. It is put on a scale where the widest reach in the project is 1, and the scale is logarithmic, so 40 places is not twice as bad as 20.
- **Churn** is how often its own lines changed in Git. A change today counts 1 and half as much for every 90 days since. Ten recent changes count as 1, the most there is.
- **Exposure** is how likely a mistake is to go unseen. It is 0.25 when a test uses the code directly, 0.15 more for each further step up to 0.7, and 1 when no test reaches it. A test that only may reach it counts as one step further away.

In the map, choose **Fault lines** to see the list, with each score drawn as a bar split into reach and churn. Select an entry and its ring appears beside it.

What it is not: a forecast of bugs. Nobody has checked these scores against real defects, the weights are my judgement, and the three parts are only things you can count. It cannot tell a careful test from one that merely runs the code, or a hard function from an easy one. Use it to decide where to read twice, not what to rewrite.

How the history is read:

- A change counts for the function whose lines it touched. Today's lines are followed back through each commit, so lines that moved and files that were renamed keep their history. A function moved to another file starts again.
- A merged branch counts as one change, however many commits it had.
- Two years are read, at most 4,000 commits. A shallow clone is read as far as it goes, and the output says that churn is undercounted.
- With no commits at all, churn is left out and the score is reach × exposure.

## Start

You need Node 24 or newer and Git. Python 3.9+ and Go are only needed for projects that use them. Your Python files are read with the newest Python on your path, which may not be the one your project runs on.

```bash
git clone https://github.com/Toyosi4real/aftershock && cd aftershock && npm install
npm start -- --repo ~/code/my-project
```

Then open http://localhost:4242. The map follows your files as you save them.

In a terminal:

```bash
node src/cli.ts check --repo ~/code/my-project              # uncommitted changes
node src/cli.ts check --base main --strict                  # a branch; exits with 1 if changed code has no test or could not be read
node src/cli.ts check --base main...                        # only what this branch changed since it left main
node src/cli.ts what-if Store.update                        # an imagined change
node src/cli.ts what-if Store.update Store.remove           # several at once
node src/cli.ts what-if src/store.ts                        # everything in a file or a folder
node src/cli.ts check --limit 100                           # longer lists; each stops at 25 otherwise
node src/cli.ts check --json                                # the full report, for scripts
node src/cli.ts fault-lines                                 # where a change is most dangerous
node src/cli.ts fault-lines src/store.ts --limit 5          # in one file or folder; --json works here too
```

Every command exits with 2 when something goes wrong, such as a name that matches nothing. If port 4242 is taken, start the map on another with `npm start -- --repo ~/code/my-project --port 4300`.

For Claude Code:

```bash
claude mcp add aftershock -- node /path/to/aftershock/src/cli.ts mcp --repo /path/to/my-project
```

This adds four read-only tools: `check_changes`, `what_if`, `find_code` and `fault_lines`. An agent can give `fault_lines` a file to ask what to be careful around before it edits there.

## How it works

1. **Each language is read by its own parser.** TypeScript's type checker, Python's `ast` module and Go's `go/types` all report the same simple facts: what exists, and what uses what. Your code is never run.
2. **Two versions are compared by meaning.** Each function is hashed without comments or layout, so reformatting a file or moving code around in it is not a change. Pointing an import somewhere else is.
3. **The change is followed outwards** through calls, types, inheritance, interfaces, pytest fixtures and code that runs when a file loads.
4. **Doubt is shown.** A step through an interface, a matching name or a script started by its path is marked as possible, and drawn as a dashed line.

It works offline, listens only on your own computer and never writes to your project.

## Limits

- It cannot see through network calls, generated code or names built while the program runs. Run every test before you release.
- Changed settings, styles and data files are listed, not traced.
- The fault line score is a rule of thumb. It has not been tested against real bugs the way test picking has.
- JavaScript tests are run by file, with Vitest, Jest, Mocha, AVA, Playwright or Bun where the file or its package names one and with `node --test` otherwise. Python and Go tests are run by name, Python's with pytest, or with `unittest` or Django's own runner in a project that uses one of them and never mentions pytest. They go through uv, Poetry or Pipenv where the project keeps its environment with one.
- Python has no required types, so it follows fewer method calls there than in TypeScript or Go.

## Work on it

`npm run check` runs the type check, the tests and the build. The interface is in `web`, the language readers are in `src/typescript.ts` and `extractors`.
