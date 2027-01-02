<div align="center">

<img src="https://raw.githubusercontent.com/kafk3d/crapify/main/docs/logo.svg" width="96" alt="A small poop that looks around with big eyes">

# crapify

**Crapify your code, see who notices**

Plants realistic bugs in a copy of your repo and shows which ones<br>your tests and your AI code reviewer let through

[![npm](https://img.shields.io/npm/v/crapifyme?color=e58b76&label=npm)](https://www.npmjs.com/package/crapifyme)
[![CI](https://github.com/kafk3d/crapify/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/kafk3d/crapify/actions/workflows/ci.yml)
[![Node](https://img.shields.io/node/v/crapifyme?color=e58b76)](https://nodejs.org)
[![License: MIT](https://img.shields.io/npm/l/crapifyme?color=e58b76)](https://github.com/kafk3d/crapify/blob/main/LICENSE)

[Website](https://crapify.me) · [Tests](#which-bugs-do-my-tests-miss) · [Fix](#write-the-missing-tests) · [Pull requests](#on-every-pull-request) · [Reviewers](#which-bugs-does-my-ai-reviewer-miss) · [Agents](#for-coding-agents) · [Benchmarks](https://github.com/kafk3d/crapify/tree/main/docs/benchmarks/2027-01-01) · [Contributing](https://github.com/kafk3d/crapify/blob/main/CONTRIBUTING.md)

</div>

```bash
npx crapifyme
```

![A run on a small Python library: the tests miss 3 of 8 planted bugs](https://raw.githubusercontent.com/kafk3d/crapify/main/docs/demo.svg)

That is a real run on [itsdangerous](https://github.com/pallets/itsdangerous), a small and carefully tested library.

## Why

Green tests say that nothing broke. They do not say that anyone would notice if it did. Coverage does not either: it counts lines that run, not results that somebody checks. So crapify breaks the code and looks who notices.

| | |
|---|---|
| 💩 **Realistic bugs** | More than 20 kinds per language, the sort that reads fine in a diff |
| 🩹 **Fixes what it finds** | Your agent writes the missing tests, and each one has to prove itself |
| 🧪 **Tests and reviewers** | Scores your test suite, your type checker, Claude Code, Codex or any other reviewer |
| 🔒 **Safe** | Works in a throwaway copy. Your files stay as they are, unless you ask for the new tests |
| 🆓 **Free and local** | Testing your tests needs no account and no tokens |
| 🤖 **Made for agents** | A skill, `--json` everywhere, and exit codes that mean something |

It works on JavaScript, TypeScript, Python and Godot games (GDScript). It is free and runs on your machine. You need Node 22.12 or newer and a git repository whose tests pass.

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

With Vitest, Jest and pytest it first tries the tests that get to the broken line, and runs the rest only when those stay green. Other runners start from the top for each bug, so a slow suite takes its time: lower `--bugs`, or point `--test` at the part that matters.

### Godot games

Run the same `npx crapifyme` in the folder of your game. It knows mistakes that only games have: a forgotten `delta`, a signal that nobody connects, `duplicate()` missing so that all enemies share their health, no check of `is_multiplayer_authority()`.

- Tests written with GUT or gdUnit4 are found by what they extend. So are plain scripts and scenes named `test_*.gd` or `*_test.gd` that end with `quit(1)` when something is wrong
- Each run gets an empty home folder, so your savegames in `user://` are never read or changed
- Files that git ignores come along when your scripts name them, such as baked light or translations. Files that look like secrets do not
- Bugs that Godot would not compile are left out. So is code that only your own tools load
- It picks the Godot that fits `project.godot`. Choose another one with `--godot <path>`
- It checks logic such as damage, saving or the inventory. Whether a jump feels right is still up to you

## Write the missing tests

```bash
npx crapifyme fix
```

Claude Code or Codex writes a test for each bug that your tests missed. crapify keeps a test only when it passes on your code, fails with the bug in place, and passes again. Existing tests cannot be changed, only added to. You get a patch to read and apply, or pass `--apply` to have the tests in your files right away.

This is one of three that it wrote for itsdangerous:

```diff
+    def test_sig_error_date_signed_epoch(self, signer):
+        with freeze_time("1970-01-01"):
+            signed = signer.sign("my string").replace(b"my", b"other", 1)
+
+        with pytest.raises(BadTimeSignature) as exc_info:
+            signer.unsign(signed)
+
+        assert exc_info.value.date_signed == datetime(1970, 1, 1, tzinfo=timezone.utc)
```

When no test can tell a planted bug from the real code, it says so, and you know that the bug is harmless. Read the tests before you commit them: they describe what your code does today, which is not always what it should do. This uses your own plan or API key, and asks first.

## On every pull request

```yaml
# .github/workflows/crapify.yml
name: crapify
on: pull_request
permissions:
  contents: read
  pull-requests: write
concurrency:
  group: crapify-${{ github.ref }}
  cancel-in-progress: true
jobs:
  crapify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 24
      - run: npm ci
      - uses: kafk3d/crapify@v2
```

It plants bugs in the lines that the pull request changed, marks the ones that no test notices right in the diff, and keeps one comment up to date. It needs no API key and no account. Set `fail-under: 80` to turn it into a check. If `npm test` also checks types or formatting, set `test` to the command that runs only the tests, such as `test: npx vitest run`, and it gets much faster. [All settings](https://github.com/kafk3d/crapify/blob/main/action.yml) · [On the GitHub Marketplace](https://github.com/marketplace/actions/crapifyme)

Use it with `pull_request`, not with `pull_request_target`, because it runs the tests of the pull request.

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

Reviews use your own plan or API key. crapify tells you how many it will run and asks first.

### How good are they?

We gave the same planted bugs from four open source libraries to three Claude models:

| | Bugs caught | Remarks with nothing planted |
|---|---|---|
| Opus 5.6 | 17 of 17 | 44 |
| Sonnet 5.6 | 17 of 17 | 51 |
| Haiku 5.5 | 17 of 17 | 59 |

Tests do worse. In another run Claude wrote five devious bugs for [ufo](https://github.com/unjs/ufo). With each one in place, all 489 of ufo's own tests still passed. So with a strong reviewer, watch the noise, and look at your tests first.

These are small samples. [The raw data, what was left out and why](https://github.com/kafk3d/crapify/tree/main/docs/benchmarks/2027-01-01) are all there.

### Bugs that nobody planted

One of Claude's remarks in that benchmark was about a line we had not touched, and it was right. So we had Claude read the latest changes of more popular libraries. We ran every example ourselves on the published releases, then sent a fix, or a report where the project prefers that:

| | What broke | Sent |
|---|---|---|
| react-hook-form | An invalid form is submitted when one option of a radio group is disabled | [fix #14370](https://github.com/react-hook-form/react-hook-form/pull/14370), approved |
| axios | A stalled compressed download reports its error twice | [fix #11723](https://github.com/axios/axios/pull/11723) |
| sqlglot | Rounding a division gives a query that Postgres rejects | [report #9736](https://github.com/tobymao/sqlglot/issues/9736) |
| marked | Paragraphs after a list run together with a list extension | [fix #4649](https://github.com/markedjs/marked/pull/4649), approved |
| ioredis | A cluster pipeline reads the old value right after writing a new one | [fix #2425](https://github.com/redis/ioredis/pull/2425) |
| Pillow | Frames that reuse one palette list all get the last palette | [fix #11251](https://github.com/python-pillow/Pillow/pull/11251) |
| msw | Mocked iframes reach the real network when the app is open in two tabs | [report #2867](https://github.com/mswjs/msw/issues/2867) |
| tenacity | Retry classes with their own list of arguments crash on every decorated call | [fix #825](https://github.com/jd/tenacity/pull/825) |
| Redux Toolkit | Refetching the same data makes every row of a sorted list new, so all of them render again | [fix #5773](https://github.com/reduxjs/redux-toolkit/pull/5773) |
| mongoose | Filling in linked documents fails when their model comes from a virtual field and the query picks fields | [fix #17064](https://github.com/Automattic/mongoose/pull/17064) |
| Swiper | A paused slideshow starts again after a jump without animation | [report #8339](https://github.com/nolimits4web/swiper/issues/8339) |
| docx | Tables from HTML get wrong column widths when every row ends in a merged cell | [fix #4283](https://github.com/dolanmiu/docx/pull/4283) |

They were sent on 1 and 2 January 2027, and the maintainers have the last word. PapaParse, valibot and croner came out clean.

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

crapify copies what git knows, plus new files that are not ignored, into a temporary folder and works there. Only `fix --apply` writes to your project, and only to tests. Files such as `.env` or private keys that git does not track stay out. The copy links to your installed dependencies. Tests run as they normally do, so if yours write to a shared database, they will do that here too. The last report is kept in `~/.cache/crapify`.

`npx crapifyme --help` lists every option.

## Coming from version 1?

Version 1 was a set of cleanup commands (`comments`, `logs`, `imports` and others). They could break code and are gone. Running one in version 2 tells you what to use instead.

## Contributing

The most useful report is a planted bug that [makes no difference](https://github.com/kafk3d/crapify/issues/new?template=harmless-bug.yml). New kinds of bugs are welcome too, and each is a few lines of code: see [CONTRIBUTING.md](https://github.com/kafk3d/crapify/blob/main/CONTRIBUTING.md). Questions go to [Discussions](https://github.com/kafk3d/crapify/discussions).

If crapify found a hole in your tests, a star helps others find it.

## License

[MIT](https://github.com/kafk3d/crapify/blob/main/LICENSE)
