# Skill Registry — the org-knowledge moat

A **skill** is a versioned Markdown file (`SKILL.md`) that encodes how *your
organization* wants work done: PR conventions, backend layering rules, iOS
architecture patterns, the things a new senior engineer would learn in their
first month and that a generic model does not know.

Models are a commodity. Everyone has the same frontier weights. The thing that
makes *your* harness produce *your* code — code that passes *your* review, fits
*your* conventions, and ships without three rounds of nitpicks — is the
accumulated, curated knowledge in this directory. **This registry is the
proprietary moat.** It is the difference between "an LLM wrote some code" and "a
new teammate who already read the onboarding docs wrote some code."

Skills are **a shared org asset, not copy-paste prompt snippets.** They are
checked into version control, reviewed via pull request, and **owned by teams**.
When the iOS team changes how screens are registered, they update
`ios-conventions/SKILL.md` in a PR — and every agent task that touches the iOS
app immediately works the new way. There is exactly one place the convention
lives. No prompt drift, no stale copies pasted into ten task descriptions.

---

## Registry layout

```
skills/
├── README.md                          # this file
├── registry.json                      # manifest: name → path, description, intents
├── pr-workflow/
│   └── SKILL.md                        # how to write a PR
├── ts-backend-conventions/
│   └── SKILL.md                        # TypeScript backend org conventions
└── ios-conventions/
    └── SKILL.md                        # iOS app architecture + conventions
```

- **One directory per skill.** The directory name is the skill's stable `name`.
- **Each skill is a single `SKILL.md`.** Plain Markdown the agent reads verbatim
  into context. Keep it tight — context is a budget, not a dumping ground.
- **`registry.json` is the index.** It maps each skill `name` to its `path`, a
  one-line `description`, and the `appliesToIntents` it is relevant for. The
  harness reads this manifest to decide which skills to load for a given task.

### `registry.json` shape

```jsonc
{
  "version": 1,
  "skills": {
    "<name>": {
      "path": "<name>/SKILL.md",          // relative to skills/
      "description": "one line",
      "appliesToIntents": ["fix_bug", "implement_feature"]  // IntentType[] from @harness/contracts, or ["*"]
    }
  }
}
```

`appliesToIntents` uses the `IntentType` literals from `@harness/contracts`
(`investigate | fix_bug | implement_feature | run_tests`). A skill that applies
everywhere uses the wildcard `["*"]`.

---

## How a skill is selected per intent

When a task starts, the harness already knows the task's `intent` (from the
`WorkPacket`) and, where relevant, the target surface (backend / iOS / web).
Skill selection is a filter over the manifest:

1. Read `registry.json`.
2. Keep every skill whose `appliesToIntents` contains the task's `intent` **or**
   the wildcard `"*"`.
3. (Optional, surface-aware) Drop skills that are clearly off-surface — e.g. an
   iOS-only skill on a backend task. The simplest version skips this and lets
   `appliesToIntents` do all the work.
4. Concatenate the selected `SKILL.md` bodies into the agent's system context,
   ahead of the task instructions.

Worked example — an `implement_feature` task on the backend:

| skill                    | appliesToIntents                          | selected? |
|--------------------------|-------------------------------------------|-----------|
| `pr-workflow`            | `["fix_bug","implement_feature"]`         | yes       |
| `ts-backend-conventions` | `["fix_bug","implement_feature","run_tests"]` | yes   |
| `ios-conventions`        | `["implement_feature"]`                   | yes*      |

\* Manifest-selected because the iOS skill also applies to
`implement_feature`; the optional surface filter (step 3) would drop it for a
backend-only change. Start with the manifest filter; add surface awareness when
the noise justifies it.

An `investigate` (read-only) task selects only skills tagged for
`investigate` — typically just `pr-workflow` is *excluded* and convention
skills may or may not apply, keeping the read-only context lean.

---

## Adding or changing a skill (the team-ownership workflow)

1. **Open a PR.** Create or edit `<name>/SKILL.md`. Treat it like docs the whole
   org depends on, because it is.
2. **Register it.** Add/update the `<name>` entry in `registry.json` with an
   accurate `appliesToIntents`.
3. **Get it reviewed by the owning team.** The iOS team owns
   `ios-conventions`; the platform/backend team owns `ts-backend-conventions`;
   the eng-process owner owns `pr-workflow`. CODEOWNERS should enforce this.
4. **Merge.** The next task that matches picks it up automatically — no prompt
   edits, no redeploy of task templates.

### Authoring guidelines

- Write **rules and examples**, not prose. The agent follows imperative,
  checkable statements ("Errors propagate as typed `AppError`; never throw raw
  strings") far better than aspirational paragraphs.
- Show the **canonical good example** and the **anti-pattern** side by side.
- Keep each skill **single-responsibility**. `pr-workflow` is about PRs;
  it does not also explain backend layering.
- **Version intentionally.** Because skills are PR'd, `git blame` and history
  are your changelog. When a convention changes, the diff *is* the migration
  note.
