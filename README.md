# crapify

**Crapify your code, see who notices**

crapify plants realistic bugs in a copy of your repo. Then it shows you which ones your tests and your AI code reviewer let through.

```bash
npx crapifyme
```

![A run on a small Python library: the tests miss 3 of 8 planted bugs](https://raw.githubusercontent.com/kafk3d/crapify/main/docs/demo.svg)

That is a real run on [itsdangerous](https://github.com/pallets/itsdangerous), a small and carefully tested library.

It works on JavaScript, TypeScript and Python. It is free, runs on your machine, and never changes your files. You need Node 22.12 or newer and a git repository whose tests pass.

## Which bugs do my tests miss?

`npx crapifyme` takes the change you are working on, or recently changed code when there is none. It breaks one thing at a time in a throwaway copy and runs your tests. For every bug that nobody notices you learn whether the tests reach that line at all.

```bash
npx crapifyme show 14d22e                   # the diff of one bug
npx crapifyme --bug 14d22e                  # try it again after adding a test
npx crapifyme --from history                # bring back bugs you have already fixed once
npx crapifyme --guard "npx tsc --noEmit"    # see what your type checker adds
npx crapifyme --fail-under 80               # for CI
```

It finds Vitest, Jest, pytest, unittest and `npm test` by itself. For anything else, pass `--test "<command>"`.

## Which bugs does my AI reviewer miss?

```bash
npx crapifyme review --with claude,codex
```

crapify hides bugs in real changes from your repo and asks each reviewer for a review. The reviewer gets a fresh repository with two ordinary commits and is not told that it is a test. It also reviews the same change without the bugs, so you see how much it complains when nothing is planted.

A bug counts as caught only when the review describes it, backed by a word for word quote that crapify checks. If the reviewer says the same about the clean version, it does not count.

```bash
npx crapifyme review --missed               # only bugs your tests missed
npx crapifyme review --devious              # an agent writes subtle bugs
npx crapifyme review --with claude:opus,claude:haiku
npx crapifyme review --reviewer-cmd "my-reviewer --base main"
```

With `--devious`, each bug has to get past your existing tests, and a new test has to pass on your code and fail on the bug. So the difficulty grows with the models, and every bug is proven to be real. Those tests are written by the agent and run on your machine, in the copy.

Reviews use your own plan or API key. crapify tells you how many it will run and asks first. Our runs with Claude cost $0.50 to $0.70 per review at API prices.

In [a first test](https://github.com/kafk3d/crapify/tree/main/docs/benchmarks/2027-01-01) Claude Code caught all 17 planted bugs in two libraries. Five of them were devious, written for [ufo](https://github.com/unjs/ufo): with each one in place, all 489 of ufo's own tests still passed. Claude also made 63 remarks on the same changes with nothing planted. So with a strong reviewer, watch the noise, and look at your tests first.

## For coding agents

```bash
npx skills add kafk3d/crapify
```

The skill teaches your agent to plant bugs after it writes tests, add what is missing, and try the same bugs again. Every command takes `--json`.

## What it breaks

More than 20 kinds of mistakes per language, all of the sort that reads fine in a diff: a missing `await`, a removed access check, `??` turned into `||`, a swallowed error, a cache key without one of its parts, seconds taken for milliseconds, a lost lock, a mutable default argument.

## What it cannot tell you

- Some planted bugs change nothing that matters. Put their id, or a path, in `.crapifyignore`.
- Planted bugs are not the bugs you will write next week. A full score means that these were caught, not that the code is safe.
- A handful of reviews is a small sample. Run more before you draw conclusions about a reviewer.
- A flaky test can look like a catch.

## How your files stay safe

crapify copies what git knows, plus new files that are not ignored, into a temporary folder and works there. Files such as `.env` or private keys that git does not track stay out. The copy links to your installed dependencies. Tests run as they normally do, so if yours write to a shared database, they will do that here too. The last report is kept in `~/.cache/crapify`.

`npx crapifyme --help` lists every option.

## Coming from version 1?

Version 1 was a set of cleanup commands (`comments`, `logs`, `imports` and others). They could break code and are gone. Running one in version 2 tells you what to use instead.

## License

MIT
