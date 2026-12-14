---
name: flipscout-incident
description: Handle a FlipScout production incident (missing listings or alerts, broken pages, API failures, regressions) from symptom to verified fix.
disable-model-invocation: true
---
Use superpowers:systematic-debugging for steps 1–5 and superpowers:verification-before-completion before step 12. No speculative patches.

1. Confirm the symptom with real evidence (/flipscout-health; screenshots or ntfy history).
2. Production logs: `gh api repos/schoolkovak/FlipScout1/actions/jobs/<job>/logs`, `state.json` `runs[].errors`, Vercel (MCP if authorized).
3. Identify the failing component (scheduler, watcher, provider, rules, verification, delivery, publish, deploy).
4. Compare with the last working version: `git log`, `git diff <good>..<bad> -- <files>`; check docs/KNOWN_ISSUES.md for the same pattern.
5. State the root cause with the evidence that proves it.
6. Targeted fix on the session branch.
7. Regression test that fails before and passes after.
8. `npm test`, `npm run build`.
9. /flipscout-deploy.
10. Verify the real production behavior that was broken (not just CI).
11. Record it in docs/KNOWN_ISSUES.md (symptom, cause, fix, evidence).
12. Report what is verified, what is pending, and what is still unknown.
