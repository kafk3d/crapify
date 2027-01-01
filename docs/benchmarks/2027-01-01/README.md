# Claude Code on planted bugs, 1 January 2027

| Repository | Commit | Caught | Remarks with nothing planted | Cost |
|---|---|---|---|---|
| [pallets/itsdangerous](https://github.com/pallets/itsdangerous) | `672971d` | 6 of 6 | 21 in 4 reviews | $5.93 |
| [unjs/ufo](https://github.com/unjs/ufo) | `f06c800` | 6 of 6 | 39 in 4 reviews | $4.27 |

Made with `npx crapifyme review --with claude --yes --json` and seed 1, on Claude Code 2.1.358 with its default settings. The cost is what Claude Code reports at API prices. It leaves out grading.

The JSON files hold every bug with its diff, and the full review in which Claude reported it.

## Read this before you quote it

- Twelve bugs in two small libraries, one run each. Another run will give other numbers.
- All bugs come from the built-in catalog. They are simpler than most bugs that reach production.
- Claude also graded the reviews. Each catch needs a word for word quote from the review, which crapify checks.
- Nobody sorted the 60 remarks. Some may be real problems in the original changes.
- The report did not record the model yet. A separate call with the same settings, minutes earlier, used `claude-opus-5-6`.
