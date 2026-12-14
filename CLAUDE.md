# FlipScout — project instructions

PC-parts deal finder for a used gaming-PC flipper: saved eBay/store listings, a Flipper Deals page, and real-time phone alerts (ntfy).
Live site: https://flip-scout-ebon.vercel.app · Repo: schoolkovak/FlipScout1.

## Priorities (in this order)
1. Application reliability 2. Correctness 3. Regression prevention 4. Production verification
5. Persistent project knowledge 6. Token efficiency 7. Code simplicity.
Never trade any of 1–5 for 6–7.

## Before you change anything
Read only the docs that matter for the task:

| Doc | Read it when |
|---|---|
| `docs/ARCHITECTURE.md` | touching any code: where data comes from, flows and lives |
| `docs/DEAL_RULES.md` | deal rules, alerts, Flipper Deals, filters, price targets (the owner's current requirements) |
| `docs/KNOWN_ISSUES.md` | debugging, stores, eBay, the refresh chain — check before "fixing" anything twice |
| `docs/TESTING.md` | before every push: required tests and production checks |
| `docs/DEPLOYMENT.md` | deploys, rollback, the scheduled refresh chain, recovery, the cloud environment |
| `docs/DECISIONS.md` | before reversing an established design choice |

`docs/OVERNIGHT.md` is the dated change log (history only).

## After every meaningful change
- Update the docs it affects in the same PR (rules → `DEAL_RULES.md`, flow → `ARCHITECTURE.md`, a new choice → `DECISIONS.md`).
- Any regression or production failure found → add it to `docs/KNOWN_ISSUES.md` (symptom, root cause, fix, how it was verified).
- Add a regression test when the bug can be expressed as one (`scripts/regression.test.mjs`).

## Non-negotiables
- No secrets in the repo, ever. Keys live only in Vercel / GitHub settings (names in `.env.example`). Never hardcode an API key or invent marketplace access.
- The owner's email, phone and street address must not be committed (the delivery ZIP in code is fine).
- Real listings only: every shown or alerted item is a live, verified store/eBay listing with a direct link. Never fabricate data.
- No captcha solving, proxy tricks or bot-check evasion. A store that blocks us stays blocked (see `KNOWN_ISSUES.md`).
- Git: work on the branch the session names, open a PR into `main`, merge only when CI is green. Never force-push `main`. Never commit to the `data` branch by hand (the refresh workflow owns it).
- Production verification after every merge that changes behavior (`docs/TESTING.md` § Production). Report results honestly; "should work" is not verified.
- "tomato" from the owner = restore `main` to branch `tomato` (56d201c) through a revert PR.

## Working efficiently (never at the cost of tests, security or production verification)
- Read only task-relevant files and doc sections; use targeted `grep`/line ranges, not repo-wide scans or whole large files. Don't reread unchanged files.
- Invoke plugins, skills, subagents and parallel agents only when the task needs them. Context7 only for current library docs; Playwright only for browser checks.
- Don't rerun identical tests without a code change. Keep progress updates short; no repeated explanations.
- No unrelated audits or improvements. Make targeted edits; don't rewrite working code.
- Repetitive checks: run the deterministic commands in `/flipscout-health` (or a script), not free-form reasoning.
- Before context runs long, write confirmed discoveries into the right doc (`/flipscout-memory`).

## Commands
- `npm ci` · `npm test` (smoke + regression + search pipeline, offline) · `npm run build` (Vite) · `npm run dev` (Vite + local API on :8787).
- CI (`.github/workflows/ci.yml`) also runs `node --check` on every API/script file; add new server files there.

## Plugins and skills
This file and the owner's instructions override any plugin or skill. Project plugins (`.claude/settings.json`; setup in `docs/DEPLOYMENT.md`): superpowers, context7, playwright, typescript-lsp, pr-review-toolkit, claude-md-management, ponytail. Design plugin is off for this project.
- Superpowers: use `systematic-debugging`, `test-driven-development`, `verification-before-completion`, `receiving-code-review`. Don't auto-run `brainstorming`, `writing-plans`, `executing-plans`, `subagent-driven-development`, `using-git-worktrees`, `finishing-a-development-branch` unless asked; never create `docs/superpowers/`; this repo's PR flow replaces theirs.
- Ponytail (simplest change) never overrides tests, error handling, monitoring, security, scheduling reliability, docs or production verification. Use `/ponytail lite` or `off` for reliability investigations.
- pr-review-toolkit agents (e.g. `silent-failure-hunter`) only for risky changes (scheduler, providers, alerts). Context7 only for current library docs. Playwright for live-site checks. LSP for definitions/references where the tool exists (not in cloud sessions yet; use targeted grep).
- Project skills (`/name` or auto when relevant): `/flipscout-health`, `/flipscout-incident`, `/flipscout-alert-audit`, `/flipscout-live-test`, `/flipscout-regression`, `/flipscout-deploy`, `/flipscout-memory`, `/flipscout-api-budget`, `/flipscout-token-audit`.
