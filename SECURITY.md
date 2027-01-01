# Security

Please report a vulnerability [in private](https://github.com/kafk3d/crapify/security/advisories/new), not in a public issue. Fixes go into the latest version.

## What crapify does on your machine

- It runs your tests, and any command you pass, with your permissions. Use it on code that you would run anyway.
- It works in a temporary copy. Writing to your files or your git repository is a bug, and we treat it as a security issue.
- Files that git does not track and that look like secrets stay out of the copy, unless you pass them with `--copy`.
- Agents that review or write code get read-only tools. With `--devious`, tests that an agent wrote run in the copy on your machine.
- crapify itself sends nothing anywhere. Reviews go through the agent that you choose, under its own terms.
