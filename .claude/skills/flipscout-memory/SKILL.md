---
name: flipscout-memory
description: Keep FlipScout's permanent project knowledge (CLAUDE.md + docs/) accurate after a change, incident or new owner requirement.
disable-model-invocation: true
---
Source of truth: the GitHub repo docs. No other memory system.

1. Decide what changed: rule → docs/DEAL_RULES.md; flow/code map → docs/ARCHITECTURE.md; failure + root cause + fix + verification → docs/KNOWN_ISSUES.md (newest first, OPEN if unresolved); design choice → docs/DECISIONS.md; deploy/schedule/environment → docs/DEPLOYMENT.md; test procedure → docs/TESTING.md.
2. The owner's latest explicit instruction wins over older repo text. Note the date when a rule changes.
3. Mark what is verified in production vs only implemented. Never record a fix as verified without evidence.
4. Keep CLAUDE.md under ~60 lines: only priorities, non-negotiables, commands, the docs index and skill list.
5. Verify every number you write against the code (grep the constant).
6. Commit docs in the same PR as the code change.
