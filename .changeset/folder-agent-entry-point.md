---
'@vibase/server-d1': minor
---

The server package now ships the public Vibase skills (`skills/<name>/`), so the instance folder's one pin fixes their version. `init` writes `AGENTS.md` (what the folder is, how to work in it with the `vibase` CLI, what never to touch) and a one-line `CLAUDE.md` that imports it, in a new instance and with `--from`; a file of either name that is already there is kept, and `init` in a clone writes neither. The folder's `package.json` gains `skills` (exact version) as a dev dependency and a `prepare` script, `skills sync -a claude-code -a codex --copy -y`, so every install copies the shipped skills into `.agents/skills/` and `.claude/skills/` and records them in `skills-lock.json`.
