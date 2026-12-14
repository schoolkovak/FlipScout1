---
name: flipscout-regression
description: Before merging any FlipScout change, find what it can break, run the right tests, add targeted tests, and check the owner's deal rules still hold across categories.
disable-model-invocation: true
---
1. `git diff origin/main...HEAD --stat` and read the diff. List affected modules and the behaviors they own (docs/ARCHITECTURE.md code map).
2. Shared code fans out: `api/_lib/matching.js` and `shared/*` affect the site, the builder and alerts; `scripts/deal-alerts.mjs` affects every alert family. Grep every caller of a changed export.
3. Run `npm test` and `npm run build`. Both must pass; never delete or loosen an assertion to get green.
4. Each bug fixed or rule changed → a test in `scripts/search-pipeline.test.mjs` (accepted and rejected examples, boundary prices). Use realistic listing titles.
5. Cross-check docs/DEAL_RULES.md: does the change alter any rule not asked for? Does a fix for one category (e.g. RAM) change another (ECC, SSD lots)?
6. Workflow edits: YAML parses; test shell/jq logic on real `gh api` output.
7. Use the pr-review-toolkit `silent-failure-hunter` agent for changes to error handling, scheduling or provider code.
Report: affected areas, tests run (counts), new tests, risks not covered.
