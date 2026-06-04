# `@harness/verify` — the verification endcap (Playbook Stage 5 ★)

> Independently tests the **original acceptance criteria** end-to-end so a human
> doesn't have to run the app on every PR.

## Why this is "the real endcap"

Every earlier stage of the harness produces *intermediate* artifacts: a work
packet, a plan, a diff, a branch. None of them prove the change actually
**works**. Without independent verification, a human must check out each branch,
boot the app, and click through the acceptance criteria by hand — and that
manual step is the velocity ceiling for the whole system.

This package removes that ceiling. An *independent* verifier (it does not trust
the agent that wrote the code) builds the artifact from the branch and exercises
the original `acceptanceCriteria` as a user/client would:

- **backend** → boots the service against a throwaway **test database**, then
  fires real HTTP requests at the relevant endpoints and asserts both the
  **response schema** and the **business logic**.
- **ios** → builds the app, boots a **Simulator**, and drives it through each
  criterion with Maestro (or XCUITest), capturing a **screenshot per step**.

The output is a single normalized **`Verdict`** that gates the rest of the
pipeline.

## The common `Verdict` schema

Every verifier — regardless of surface — returns the exact same shape, imported
from `@harness/contracts` (no component redefines it):

```ts
type Verdict = {
  surface: "backend" | "ios" | "web";
  status: "pass" | "fail" | "retryable";
  failureType: string | null;        // classified category, null on pass
  artifactLinks: string[];           // screenshots, logs, test reports
  summary: string;                   // one-paragraph human summary
  checkedCriteria: {                 // one entry per acceptance criterion
    criterion: string;
    passed: boolean;
    detail: string;
  }[];
};
```

**Status semantics (enforced by the dispatcher):**

| status      | meaning                                              | effect                                             |
|-------------|------------------------------------------------------|----------------------------------------------------|
| `pass`      | built artifact satisfies every acceptance criterion  | PR creation allowed                                |
| `fail`      | a genuine failure (a criterion failed / verifier crashed) | **blocks PR creation** (`blocksPr()` returns true) |
| `retryable` | transient/environmental (DB wouldn't boot, wrong host OS) | bounded **auto-retry**; degrades to `fail` if exhausted |

Every Verdict is run through `VerdictSchema.parse(...)` before it leaves a
verifier, so downstream consumers always receive a valid, complete shape.

## Usage

```ts
import { verify, blocksPr } from "@harness/verify";

const verdict = await verify(task, {
  workdir: "/checkout/branch",       // the built artifact source
  artifactDir: "/tmp/verify-artifacts",
  maxRetries: 2,                     // bounded auto-retry on `retryable`
  // surfaceOverride: "ios",         // optional; otherwise inferred
  // publishArtifact: uploadToS3,    // optional; turn local paths into URLs
});

if (blocksPr(verdict)) {
  // status === "fail" → DO NOT open a PR. Hand back to revision/human.
}
```

The surface is inferred from `packet.constraints.surface` /
`packet.constraints.platform`, then by heuristic on the instructions/repo, and
finally defaults to `backend`. Override with `surfaceOverride`.

## ⚠ The backend-vs-iOS compute split (read this loudly)

The two surfaces have **fundamentally different hardware requirements**, and the
dispatcher must route accordingly:

### backend → Linux / Fargate ✅

Backend verification needs only Node + the service's runtime. It runs on cheap,
fast, autoscaled **Linux Fargate** tasks alongside the rest of the orchestrator.
No special hardware.

### ios → macOS only 🍎 (CANNOT run on Fargate)

**iOS verification cannot run on Linux or Fargate.** It requires a real **macOS
host with Xcode + the iOS Simulator**, because:

- `xcodebuild` (the only supported iOS build tool) is **macOS-only**.
- `xcrun simctl` (boots/controls the Simulator) is **macOS-only**.
- The iOS Simulator runtime ships only inside Xcode on macOS.
- Apple's license forbids running these tools on non-Apple hardware.

In practice that means an **EC2 Mac instance** (`mac1.metal` / `mac2.metal`) or a
self-hosted Mac runner. Those have a **24-hour minimum allocation** and cost
roughly **10–20×** a Linux task, so the recommended topology is:

- Route **only** `surface: "ios"` packets to the Mac pool.
- Keep a **warm Mac** rather than launching one per task (the 24h floor makes
  per-task Macs wasteful).
- Everything else (backend, and the future web surface) stays on Linux.

To keep this safe, `verifyIos()` **guards on the host OS**: if it's invoked on a
non-macOS host it returns a `retryable` Verdict with `failureType:
"wrong_host_os"` instead of a false `fail`, so the dispatcher can reroute to a
Mac worker.

## Files

| Path | Purpose |
|------|---------|
| `src/verify.ts` | Dispatcher: surface resolution, `blocksPr()`, bounded retry. **Main entry.** |
| `src/backend-verify.ts` | Backend surface: test-DB lifecycle + supertest-style HTTP assertions. |
| `src/ios-verify.ts` | iOS surface: xcodebuild → simctl → Maestro/XCUITest + screenshots. macOS-only. |
| `src/types.ts` | Internal option types (`VerifyOptions`, `VerifyDispatchOptions`). |
| `flows/example-login.yaml` | Sample Maestro flow exercising the "login succeeds" criterion. |

## What you must wire per app (the TODOs)

The harness ships the lifecycle, normalization, retry/fail classification, and
request/drive layers. Two app-specific seams are marked with clear `TODO(app)`
comments:

**backend** (`backend-verify.ts`):
1. `startService()` — provision + migrate + seed a **test database**, then start
   your server bound to an ephemeral port with that DB URL. Return a `stop()`.
2. `criterionPlan()` — map each acceptance criterion to an HTTP probe +
   schema/business-logic assertion.

**ios** (`ios-verify.ts`):
1. `projectPath` / `scheme` / `bundleId` — your Xcode project and app identity.
2. `maestroFlowForCriterion()` — map each criterion to a Maestro flow (ideally a
   file under `flows/`).

## Dev dependencies

This is a source-only ESM package (no build). For real backend runs install:

```bash
npm i -D supertest @types/supertest vitest
```

`supertest` gives in-process HTTP assertions against an Express/Fastify app;
`vitest` is the test runner. They're referenced behind TODOs so the package
type-checks without them. The default backend path uses Node's built-in
`fetch()` against the booted server, so no extra deps are required to run it.
