---
name: crapify
description: Checks whether tests would notice a bug. Plants realistic bugs in a copy of the repo, reports which ones the tests miss, and guides you to close the gaps. Use after writing or changing tests for JavaScript, TypeScript, Python or Godot (GDScript), when asked if tests are any good, or to measure how many bugs an AI code reviewer misses.
---

# crapify

Passing tests prove little until something breaks and they notice. `crapifyme` breaks the code for you in a throwaway copy. It does not change the user's files.

## Close the gaps in the tests

1. Run `npx crapifyme --json`. It plants bugs in the current change, or in recently changed code when there is none. It is free and local. Allow a few minutes on a slow suite.
2. Look at each entry of `bugs` whose `results` has `verdict` `missed` or `not-exercised`. `bug.diff` shows what was broken and `bug.why` how that hurts.
   - `reached: true`: tests run the line and check nothing about it. Add or sharpen an assertion.
   - `reached: false` or `not-exercised`: no test gets there. Write one.
3. Write a test for the correct behaviour, in the style of the existing tests. Name it after the behaviour, not after the planted bug. Take the expected value from the spec, the docs or the callers: if the current code looks wrong, tell the user instead of locking it in.
4. Try the same bugs again: `npx crapifyme --bug <id>,<id> --json`. Repeat until they are caught.
5. Run the project's normal test command once more and report what you added.

`npx crapifyme fix` hands these steps to another agent and spends the user's plan or credit. You can write tests yourself, so use it only when the user asks for it.

Do not change production code to make a bug go away. Some planted bugs make no difference to behaviour. When you can explain why, add the id to `.crapifyignore` with a short reason after `#`, and tell the user.

## Measure a code reviewer

`npx crapifyme review --with claude,codex --json` hands pull requests with planted bugs to real reviewers. This spends the user's plan or API credit, so ask first. Without `--yes` the command only prints how many reviews it would run.

- `reviewers[].caught` of `planted`: bugs the reviewer reported.
- `reviewers[].cleanFindings`: what it raised on the same change without the bugs. Some of it may be real.
- `--missed` uses the bugs that the tests missed in the last run.
- `--reviewer-cmd "<command>"` measures any other reviewer.

## When it does not start

- Tests are red without bugs: fix that first, or pass the right command with `--test "<command>"`.
- Tests need a build or an ignored file: `--setup "npm run build"`, `--copy .env.test`.
- Godot games: run it in the folder with `project.godot`. Tests that need a window are left out, and a note says how many.
- "not tried within": raise `--budget <seconds>` or lower `--bugs <n>`.

Exit codes: 0 done, 1 below `--fail-under <percent>`, 2 could not run, 3 no code to break in this change.
