#!/usr/bin/env bash
# Claude Code dev environment for FlipScout (cloud sessions). Run from the repo
# root by the "FlipScout1" environment's setup script on every fresh container.
# Idempotent; never fails the session start; prints what failed. No secrets.
cd "$(dirname "$0")/.." || exit 0
fail=0
note() { echo "[flipscout-setup] $*"; }

# App dependencies.
[ -d node_modules ] || npm ci --no-audit --no-fund >/dev/null 2>&1 || { note "npm ci failed"; fail=1; }

# Language server for the typescript-lsp plugin (JS/JSX code intelligence).
command -v typescript-language-server >/dev/null ||
  npm i -g typescript-language-server@4 typescript@5 >/dev/null 2>&1 || { note "typescript-language-server not installed"; fail=1; }

if command -v claude >/dev/null; then
  # Marketplaces (also declared in .claude/settings.json; Ponytail pinned there).
  have=$(claude plugin marketplace list 2>/dev/null)
  echo "$have" | grep -q claude-plugins-official || claude plugin marketplace add anthropics/claude-plugins-official >/dev/null 2>&1 || { note "marketplace claude-plugins-official failed"; fail=1; }
  echo "$have" | grep -q "ponytail" || claude plugin marketplace add "DietrichGebert/ponytail#5cc61361772831d090f2f4c37129580d3be692ff" >/dev/null 2>&1 || { note "marketplace ponytail failed"; fail=1; }
  installed=$(claude plugin list 2>/dev/null)
  for p in superpowers@anthropic-plugin-directory context7@anthropic-plugin-directory playwright@anthropic-plugin-directory \
           typescript-lsp@claude-plugins-official pr-review-toolkit@claude-plugins-official claude-md-management@claude-plugins-official \
           ponytail@ponytail; do
    echo "$installed" | grep -q "> $p" && continue
    claude plugin install "$p" --scope project >/dev/null 2>&1 || { note "plugin $p not installed"; fail=1; }
  done
else
  note "claude CLI not found; plugins skipped"; fail=1
fi
[ "$fail" = 0 ] && note "ok" || note "finished with errors (see above)"
exit 0
