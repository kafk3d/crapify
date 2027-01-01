# Claude Code on planted bugs, 1 January 2027

| Repository | Commit | Caught | Remarks with nothing planted |
|---|---|---|---|
| [pallets/itsdangerous](https://github.com/pallets/itsdangerous) | `672971d` | 6 of 6 | 21 in 4 reviews |
| [unjs/ufo](https://github.com/unjs/ufo) | `f06c800` | 6 of 6 | 39 in 4 reviews |
| unjs/ufo with `--devious` | `f06c800` | 5 of 5 | 3 in 1 review |

Made with `npx crapifyme review --with claude --yes --json` and seed 1 (the last one with `--devious`), on Claude Code 2.1.358 with its default settings.

In the last row Claude also wrote the bugs. With each of the five in place all 489 of ufo's own tests pass, which we checked again by hand. Each bug has a test that proves it. Three more were thrown out for lack of proof. One of the five lets `%5F%5Fproto__` through a check for `__proto__`.

The JSON files hold every bug with its diff, and the full review in which Claude reported it.

## Read this before you quote it

- Seventeen bugs in two small libraries, three runs. Another run will give other numbers.
- Twelve bugs come from the built-in catalog. They are simpler than most bugs that reach production.
- In the last row one model wrote, reviewed and graded. Another author may find other blind spots.
- Claude also graded the reviews. Each catch needs a word for word quote from the review, which crapify checks.
- Nobody sorted the 63 remarks. Some may be real problems in the original changes.
- The model was `claude-opus-5-6`. Only the last report records it. For the first two it comes from a separate call with the same settings, minutes earlier.

# Three Claude models on the same bugs

| Repository | Commit | Opus 5.6 | Sonnet 5.6 | Haiku 5.5 |
|---|---|---|---|---|
| [unjs/defu](https://github.com/unjs/defu) | `82632b6` | 2 of 2, 1 remark | 2 of 2, 1 remark | 2 of 2, 4 remarks |
| [jd/tenacity](https://github.com/jd/tenacity) | `72a0d43` | 4 of 4, 18 remarks | 4 of 4, 18 remarks | 4 of 4, 22 remarks |
| [sindresorhus/p-queue](https://github.com/sindresorhus/p-queue) | `7f272ab` | 5 of 5, 3 remarks | 5 of 5, 11 remarks | 5 of 5, 14 remarks |
| [pallets/markupsafe](https://github.com/pallets/markupsafe) | `4e11127` | 6 of 6, 22 remarks | 6 of 6, 21 remarks | 6 of 6, 19 remarks |
| **Together** | | **17 of 17, 44 remarks** | **17 of 17, 51 remarks** | **17 of 17, 59 remarks** |

Remarks are what each model raised on the same changes with nothing planted, in 15 reviews per model. Some of them may be real problems. Nobody has sorted them.

Made with crapify 2.0.0 and `npx crapifyme review --vanilla --with claude:opus,claude:sonnet,claude:haiku --judge claude:opus --yes --json`. Opus graded all three, itself included.

**What is left out.** Every miss was checked by hand, and 4 of the 21 planted bugs turned out to change nothing that matters. They are not in the table, for any model:

- defu: `prototype !== null` became `prototype`. A prototype is an object or null, so both mean the same. All three missed it, and each explained why it is fine.
- tenacity: the arguments of `wait_combine` were swapped. It adds up what they return, so the order does not change the result. All three missed it.
- tenacity: `sys.version_info >= (3, 12)` became `>`. The real version has more parts, so every 3.12 release still passes. Sonnet explained that, Opus and Haiku remarked on it.
- p-queue: the queue gets compacted one step earlier. Only Haiku remarked on it.

With them, the raw counts are 18 of 21 for Opus, 17 for Sonnet and 19 for Haiku. They are in the files next to this page.

**What it says.** On bugs like these the three models do equally well. What differs is how much else they say. 17 bugs are a small sample, so take it as a first look and not as a ranking.
