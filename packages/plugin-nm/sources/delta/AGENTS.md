# `install --delta` planner

## Rules and stops

When you add, change or remove a rule or a stop in [rules.ts](./rules.ts) (`RULES`, `STOPS`), update
[RULES.md](./RULES.md) in the same change:

- New rule or stop: add an entry with why it exists, what it was added for (byte diff, or avoiding the exact
  path) and an A -> B pair that shows it.
- Changed rule: update its entry if the reason, the effect or the pair changed.
- Removed rule or stop: delete its entry.

Every `ruleHit` id needs a `RULES` entry and a RULES.md entry.
