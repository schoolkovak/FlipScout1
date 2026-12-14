---
name: flipscout-deploy
description: Get a FlipScout change into production and prove it arrived — branch, tests, PR, CI, merge, Vercel SHA, runtime and data checks.
disable-model-invocation: true
---
Follow CLAUDE.md git rules (session branch → PR into main → CI green → merge). Never force-push main. Merge only when the owner's instructions allow it.

1. Branch is the one the session names; `git status` clean except intended files; scan the diff for secrets and personal data.
2. `npm test`, `npm run build` (and /flipscout-regression for risky changes).
3. Push, open the PR with `gh api repos/schoolkovak/FlipScout1/pulls -f ...`; wait for check-runs: `gh api repos/schoolkovak/FlipScout1/commits/<sha>/check-runs --jq '.check_runs[]|[.name,.status,.conclusion]|@tsv'` (`build` must be success).
4. Merge: `gh api -X PUT repos/schoolkovak/FlipScout1/pulls/<n>/merge -f merge_method=merge`.
5. Production SHA: `gh api "repos/schoolkovak/FlipScout1/deployments?environment=Production&per_page=1" --jq '.[0].sha'` equals the merge SHA, then its status is success (`.../deployments/<id>/statuses`).
6. Runtime: hit the endpoint the change touched (docs/TESTING.md § Production).
7. Builder changes: the next "Refresh listings" run uses the new SHA (`head_sha`), finishes `success`, and `state.json` `updatedAt` advances.
Report each step with its evidence. "Deployed" means step 5 passed; "working" means 6–7 passed.
