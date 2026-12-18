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

## Layout of the CI path

[ci.ts](./ci.ts) (`runInstallDelta`) runs the planner's stages in order, one module each under
[planner/](./planner): changed files, source delta, state file, seeds, working uses, walks, peer decisions,
edits, placement, tree delta, apply, builds and scripts. Shared helpers sit beside them (`git.ts`,
`lockfile.ts`, `lockfileView.ts`, `manifests.ts`, `ranges.ts`, `scripts.ts`, `common.ts`). The changed-files
stage also starts work that runs beside the later stages: the lockfile side of the source delta (`lockDelta.ts`)
and the download-only head start (`headStart.ts`); what it starts that holds a process or a download registers
an end in `stops` (`context.ts`).

- Each stage takes one object and destructures what it reads; its `<Stage>Input` type names every value and the
  stage it comes from (`From<typeof stage, ...>`, or `Base<...>` for runInstallDelta's own values).
- A stage returns only what a later stage reads. To pass on a new value, add it to the stage's return and to the
  reading stage's input type and destructuring.
- Stages run in order and never run twice: a value a stage returns is the same object the later stages see, so maps
  and sets filled later are seen by the closures that read them. Do not reassign a returned `let` in a later stage;
  give the owning stage a function that does it (`fixChains` in `uses.ts`).
