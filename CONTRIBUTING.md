# Contributing

Thanks for looking under the lid. Bug reports, harmless bugs that crapify should not plant, and ideas for new kinds of bugs are all welcome.

## Set up

You need Node 22.12 or newer, git and Python 3.

```bash
git clone https://github.com/kafk3d/crapify && cd crapify
npm ci --ignore-scripts
npm run build          # also copies the grammars, which the tests need
npm test
node dist/cli.js       # try it on this repo: add --copy grammars
```

`npm run check` is what CI runs: types, build and tests. `npm run format` formats the code.

## Where things are

| Path | What it does |
|---|---|
| `src/operators/` | The kinds of bugs, one small object each |
| `src/plant.ts` | Finds the places where they fit and picks a varied set |
| `src/repo.ts`, `src/testbed.ts` | The throwaway copies. Nothing here may write to the user's files |
| `src/tests.ts`, `src/runners.ts` | Runs the tests against each bug |
| `src/scout.ts` | Learns which tests get to which bug |
| `src/review.ts`, `src/judge.ts`, `src/agents.ts` | Asks reviewers and checks what they said |
| `src/fix.ts` | Tests written by an agent, each proven to catch its bug |
| `action.yml`, `action/` | The GitHub Action |
| `src/devious.ts` | Bugs written by an agent, each proven by a test |

## Add a kind of bug

An operator looks at one syntax node and says how to break it. Look at the existing ones in `src/operators/js.ts` and `src/operators/python.ts`.

A good one is a mistake that people really make, reads fine in a diff, and changes what the code does. When you cannot be sure that it does, return `null`: a harmless bug wastes the time of everybody who reads the report. Add two tests to `test/operators.test.ts`, one where it fires and one where it must stay quiet.

## Report a harmless bug

If crapify planted something that makes no difference, [tell us](https://github.com/kafk3d/crapify/issues/new?template=harmless-bug.yml). These reports improve the tool the most.

## Pull requests

Keep them small and say what a user gets from the change. New behaviour needs a test. To add a runtime dependency, open an issue first: there are two, and it should stay close to that.
