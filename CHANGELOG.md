# Changelog

Versions follow [semantic versioning](https://semver.org).

## 2.0.0 (2027-01-01)

A new tool. crapify plants realistic bugs in a copy of your repo and shows who misses them.

- `crapifyme` finds the bugs that your tests miss, in JavaScript, TypeScript and Python
- `crapifyme review` measures Claude Code, Codex or any other reviewer on planted bugs and on clean code
- `--devious` lets an agent write subtle bugs, each proven by a test
- `--from history` brings back bugs that you have already fixed once
- `--guard` tries another check, such as your type checker
- A skill for coding agents: `npx skills add kafk3d/crapify`

**Breaking:** the cleanup commands of version 1 are gone, because they could break code. Running one says what to use instead.
