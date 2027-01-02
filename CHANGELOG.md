# Changelog

Versions follow [semantic versioning](https://semver.org).

## 2.3.2 (2027-01-02)

- The report says "caught the only bug" when one was planted
- The action has eyes instead of a warning sign on the GitHub Marketplace

## 2.3.1 (2027-01-01)

- Fewer harmless bugs in JavaScript and TypeScript: a boundary that moves in `i < n && list[i] < x` only reads past the end of the list, where the condition ends anyway

## 2.3.0 (2027-01-01)

- Godot: `npx crapifyme` works in games written in GDScript, with GUT, gdUnit4, or plain test scripts and scenes. 21 kinds of bugs, most of them only known from games
- `--godot <path>` chooses the Godot to use
- Large files are searched for places to break up to 15 times faster
- Fixed: a repository with git submodules could not be tested, as their folders were empty in the copy. They now come along as they are on disk, uncommitted changes and nested ones included

## 2.2.1 (2027-01-01)

- The action is called crapifyme on the GitHub Marketplace. Workflows keep using `kafk3d/crapify@v2`

## 2.2.0 (2027-01-01)

- Faster with Vitest, Jest and pytest: crapify learns from its first run which tests get to which bug, and tries those first. The rest run only when nobody noticed
- Fixed: with Vitest and Jest a bug could be reported as missed when only a test that starts the program as a separate process catches it. Missed bugs now get a try on the whole suite first
- Coverage is switched off while crapify runs Vitest and Jest
- Fewer harmless bugs: a boundary that moves in `a > b ? a : b` or `if (a > b) b = a` changes nothing

## 2.1.1 (2027-01-01)

- Published from GitHub Actions with a signed record of the commit that it was built from. The tool itself has not changed

## 2.1.0 (2027-01-01)

- `crapifyme fix` writes the missing tests with Claude Code or Codex. A test is kept only when it passes on your code and fails with the bug
- A GitHub Action marks the bugs that no test notices in the diff of a pull request
- `--md` shows the diff of each missed bug
- Exit code 3 when a change has no code to break
- Faster: one full test run less at the start, and one less for each file whose bug is caught
- Fewer harmless bugs: null checks on values that are never falsy, arguments whose order makes no difference, `sys.version_info`, and the size at which a buffer gets tidied
- Fixed: with `--devious`, a test that an agent placed in `node_modules` would have been written to your real packages for the length of one run

## 2.0.0 (2027-01-01)

A new tool. crapify plants realistic bugs in a copy of your repo and shows who misses them.

- `crapifyme` finds the bugs that your tests miss, in JavaScript, TypeScript and Python
- `crapifyme review` measures Claude Code, Codex or any other reviewer on planted bugs and on clean code
- `--devious` lets an agent write subtle bugs, each proven by a test
- `--from history` brings back bugs that you have already fixed once
- `--guard` tries another check, such as your type checker
- A skill for coding agents: `npx skills add kafk3d/crapify`

**Breaking:** the cleanup commands of version 1 are gone, because they could break code. Running one says what to use instead.
