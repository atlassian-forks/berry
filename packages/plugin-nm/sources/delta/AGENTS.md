# `install --delta` planner

## Rules and stops

When you add, change or remove a rule or a stop in [rules.ts](./rules.ts) (`RULES`, `STOPS`), update
[RULES.md](./RULES.md) in the same change:

- New rule: add an entry with why it exists, what it was added for (byte diff, or avoiding the exact path),
  what goes wrong without it and an A -> B pair that shows it.
- New stop: add an entry with why the planner stops, what the fast path would do without it (the byte diff
  a wrong guess causes), the failing pair that led to it if there is one (or "none recorded"), and the commit
  that adds it.
- Changed rule or stop: update its entry if the reason, the effect or the pair changed.
- Removed rule or stop: delete its entry.

Every `ruleHit` id needs a `RULES` entry and a RULES.md entry, and every `STOPS` id a RULES.md entry.
