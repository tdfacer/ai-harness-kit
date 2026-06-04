# Skill: pr-workflow

How this org opens pull requests. Follow this whenever you create a PR.

## Rules

1. **Draft by default.** Open every PR as a **draft** unless the task explicitly
   says to open it ready-for-review. A draft says "this is the agent's proposal,
   a human must look before merge." Mark ready only when a human asks.
2. **One PR, one concern.** If the work splits into unrelated changes, that is a
   signal to escalate, not to bundle.
3. **Always link the ticket.** Every PR references the originating ticket/work
   item so the trail from request → change is never broken.
4. **Never include secrets, tokens, or `.env` values** in the title, body, or
   diff.

## Title format

```
<type>(<scope>): <imperative summary>
```

- `<type>` ∈ `feat | fix | refactor | docs | test | chore | perf`
- `<scope>` is the package/module touched (e.g. `auth`, `billing-api`, `ios-feed`)
- Summary is imperative and ≤ 60 chars: "add", "fix", "remove" — not "added".

Good: `fix(billing-api): handle null invoice on refund`
Bad:  `Fixed a bug` · `Updates` · `feat: lots of changes to the billing system and also some auth stuff`

## Description template

Use exactly these sections. Omit a section only if it is genuinely empty.

```markdown
## What
<one paragraph: what this PR changes and why>

## Linked ticket
Closes <TICKET-ID>          <!-- or "Relates to <TICKET-ID>" if not fully closing -->

## How
- <bullet per notable implementation decision>

## Testing
- <how this was verified: commands run, cases covered, verifier surface>

## Risk / rollback
- <blast radius, feature flags, how to revert>
```

## Checklist before opening

- [ ] Branch name is `<type>/<ticket-id>-<short-slug>` (e.g. `fix/BIL-412-null-invoice`).
- [ ] Title matches the `<type>(<scope>): <summary>` format.
- [ ] Description has **What**, **Linked ticket**, **How**, **Testing**, **Risk/rollback**.
- [ ] Ticket is linked with a closing keyword (`Closes`/`Fixes`) when appropriate.
- [ ] PR is opened as a **draft**.
- [ ] No secrets in the diff or description.

## What NOT to do

- Do **not** push directly to the default branch.
- Do **not** open a non-draft PR on your own initiative.
- Do **not** leave the description empty or write only "see commits".
- Do **not** mix refactors with behavior changes in one PR without calling it out.
