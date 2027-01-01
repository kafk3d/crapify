# Claude Code on planted bugs, 1 January 2027

| Repository | Commit | Caught | Remarks with nothing planted | Cost |
|---|---|---|---|---|
| [pallets/itsdangerous](https://github.com/pallets/itsdangerous) | `672971d` | 6 of 6 | 21 in 4 reviews | $5.93 |
| [unjs/ufo](https://github.com/unjs/ufo) | `f06c800` | 6 of 6 | 39 in 4 reviews | $4.27 |
| unjs/ufo with `--devious` | `f06c800` | 5 of 5 | 3 in 1 review | $2.43 |

Made with `npx crapifyme review --with claude --yes --json` and seed 1 (the last one with `--devious`), on Claude Code 2.1.358 with its default settings. The cost is what Claude Code reports at API prices. It leaves out grading.

In the last row Claude also wrote the bugs, for another $0.76. With each of the five in place all 489 of ufo's own tests pass, which we checked again by hand. Each bug has a test that proves it. Three more were thrown out for lack of proof. One of the five lets `%5F%5Fproto__` through a check for `__proto__`.

The JSON files hold every bug with its diff, and the full review in which Claude reported it.

## Read this before you quote it

- Seventeen bugs in two small libraries, three runs. Another run will give other numbers.
- Twelve bugs come from the built-in catalog. They are simpler than most bugs that reach production.
- In the last row one model wrote, reviewed and graded. Another author may find other blind spots.
- Claude also graded the reviews. Each catch needs a word for word quote from the review, which crapify checks.
- Nobody sorted the 63 remarks. Some may be real problems in the original changes.
- The model was `claude-opus-5-6`. Only the last report records it. For the first two it comes from a separate call with the same settings, minutes earlier.
