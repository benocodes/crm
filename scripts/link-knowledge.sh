#!/bin/sh
# Links a worktree's knowledge/ to the main checkout's clone (#776). `.agents/skills` and `.claude/skills` point into
# knowledge/agent-skills, so a worktree without the link has no skills. Runs as the root `prepare` script, so every
# `pnpm install` in a worktree does it. It never fails: CI and outside clones have no knowledge repo and need none.
root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
common=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || exit 0
main=$(dirname "$common")
[ "$root" = "$main" ] && exit 0
[ -d "$main/knowledge" ] || exit 0
[ -e "$root/knowledge" ] || [ -L "$root/knowledge" ] && exit 0
ln -s "$main/knowledge" "$root/knowledge"
