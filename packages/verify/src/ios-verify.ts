/**
 * ============================================================================
 *  ios-verify.ts — the iOS verification surface (Playbook Stage 5 ★)
 * ============================================================================
 *
 *  ┌──────────────────────────────────────────────────────────────────────┐
 *  │  ⚠  macOS HARDWARE REQUIREMENT — READ THIS FIRST  ⚠                   │
 *  │                                                                        │
 *  │  iOS verification CANNOT run on Linux/Fargate. It requires a real     │
 *  │  macOS host with Xcode + the iOS Simulator, because:                  │
 *  │                                                                        │
 *  │    • `xcodebuild` (the only supported iOS build tool) is macOS-only.  │
 *  │    • `xcrun simctl` (boots/controls the Simulator) is macOS-only.     │
 *  │    • The iOS Simulator runtime ships only inside Xcode on macOS.      │
 *  │    • Apple's license forbids running these on non-Apple hardware.     │
 *  │                                                                        │
 *  │  COMPUTE SPLIT (see README.md):                                       │
 *  │    backend  →  Linux Fargate (cheap, fast, autoscaled)                │
 *  │    ios      →  EC2 Mac instance (`mac1.metal` / `mac2.metal`) OR a    │
 *  │               self-hosted Mac runner. These have a 24h minimum        │
 *  │               allocation and cost ~10–20x a Linux task — so the       │
 *  │               dispatcher routes ONLY ios-surface packets here and     │
 *  │               keeps a warm Mac pool rather than launching per-task.   │
 *  │                                                                        │
 *  │  If verifyIos() detects it is NOT on macOS, it returns a `retryable`  │
 *  │  Verdict (failureType: "wrong_host_os") so the dispatcher can reroute │
 *  │  to a Mac worker instead of recording a false `fail`.                 │
 *  └──────────────────────────────────────────────────────────────────────┘
 *
 *  PIPELINE (each step writes a screenshot artifact):
 *    1. build      — `xcodebuild` the .app for the simulator SDK.
 *    2. boot        — `xcrun simctl boot <udid>` + install the built .app.
 *    3. drive       — exercise each acceptance criterion as a USER would, via
 *                     Maestro (preferred, declarative YAML) OR XCUITest.
 *    4. screenshot — capture one PNG per step into artifactDir.
 *    5. normalize   — fold per-criterion results into a single Verdict (ios).
 *
 *  A sample Maestro flow lives at `flows/example-login.yaml` (and is echoed in a
 *  comment near MAESTRO_LOGIN_FLOW below).
 * ============================================================================
 */

import {
  VerdictSchema,
  type CheckedCriterion,
  type Verdict,
  type WorkPacket,
} from "@harness/contracts";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { VerifyOptions } from "./types.js";

/** Thrown for transient/environmental problems → produces a `retryable` Verdict. */
export class RetryableError extends Error {
  override readonly name = "RetryableError";
}

// ---------------------------------------------------------------------------
// iOS-specific options
// ---------------------------------------------------------------------------

export interface IosVerifyOptions extends VerifyOptions {
  /**
   * Path to the Xcode project or workspace, relative to workdir.
   * TODO(app): set this (e.g. "MyApp.xcworkspace").
   */
  readonly projectPath?: string;
  /** Xcode scheme to build. TODO(app): set this (e.g. "MyApp"). */
  readonly scheme?: string;
  /** Simulator device name to boot, e.g. "iPhone 15". Default "iPhone 15". */
  readonly simulatorDevice?: string;
  /** Driver to use for UI automation. Default "maestro". */
  readonly driver?: "maestro" | "xcuitest";
  /** App bundle identifier (used by simctl install/launch). TODO(app): set this. */
  readonly bundleId?: string;
}

// ---------------------------------------------------------------------------
// Sample Maestro flow (mirror of flows/example-login.yaml)
// ---------------------------------------------------------------------------
//
// Maestro is a declarative mobile UI test runner (https://maestro.mobile.dev).
// One flow == one acceptance criterion, driven exactly as a user would. Each
// `takeScreenshot` becomes an artifact link in the Verdict.
//
// flows/example-login.yaml:
//
//   appId: com.example.myapp            # TODO(app): your bundle id
//   ---
//   - launchApp
//   - takeScreenshot: 01-launch
//   - tapOn: "Email"
//   - inputText: "verify-user@example.com"
//   - tapOn: "Password"
//   - inputText: "correct-horse-battery-staple"
//   - takeScreenshot: 02-credentials-entered
//   - tapOn: "Log In"
//   - assertVisible: "Welcome back"      # business-logic assertion: login succeeded
//   - takeScreenshot: 03-logged-in
//
export const MAESTRO_LOGIN_FLOW = `appId: com.example.myapp
---
- launchApp
- takeScreenshot: 01-launch
- tapOn: "Email"
- inputText: "verify-user@example.com"
- tapOn: "Password"
- inputText: "correct-horse-battery-staple"
- takeScreenshot: 02-credentials-entered
- tapOn: "Log In"
- assertVisible: "Welcome back"
- takeScreenshot: 03-logged-in
`;

// ---------------------------------------------------------------------------
// shell helper
// ---------------------------------------------------------------------------

interface ShResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function sh(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<ShResult> {
  return new Promise<ShResult>((resolve) => {
    const child = spawn(cmd, args, { cwd });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (d) => (stdout += String(d)));
    child.stderr.on("data", (d) => (stderr += String(d)));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: stderr + String(err) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

// ---------------------------------------------------------------------------
// Per-criterion → Maestro flow mapping
// ---------------------------------------------------------------------------

/**
 * Map an acceptance criterion to a Maestro flow file path (written under
 * artifactDir) plus the screenshot prefix to expect.
 *
 * ===========================  APP-SPECIFIC TODO  ============================
 * Replace the keyword routing with mappings for YOUR app. Ideally these flow
 * files live in this package's `flows/` dir and are parameterized; for the
 * keyword examples we synthesize a flow on the fly so the harness is runnable.
 * Return null for an un-mappable criterion (recorded honestly as failed).
 * ===========================================================================
 */
function maestroFlowForCriterion(criterion: string, bundleId: string): string | null {
  const c = criterion.toLowerCase();
  if (c.includes("login") && (c.includes("succeed") || c.includes("valid"))) {
    return MAESTRO_LOGIN_FLOW.replace("com.example.myapp", bundleId);
  }
  // TODO(app): add the rest of your criterion → flow mappings.
  return null;
}

// ---------------------------------------------------------------------------
// Lifecycle steps (all macOS-only tools)
// ---------------------------------------------------------------------------

async function xcodebuildApp(opts: IosVerifyOptions): Promise<string> {
  // TODO(app): set projectPath + scheme. We build for the simulator SDK and emit
  // the .app into a derived-data dir under artifactDir.
  const project = opts.projectPath ?? "TODO_SET_projectPath.xcworkspace";
  const scheme = opts.scheme ?? "TODO_SET_scheme";
  const derived = path.join(opts.artifactDir, "DerivedData");

  const isWorkspace = project.endsWith(".xcworkspace");
  const args = [
    isWorkspace ? "-workspace" : "-project",
    project,
    "-scheme",
    scheme,
    "-sdk",
    "iphonesimulator",
    "-configuration",
    "Debug",
    "-derivedDataPath",
    derived,
    "build",
  ];

  const res = await sh("xcodebuild", args, opts.workdir, 20 * 60_000);
  if (res.code === 127) {
    throw new RetryableError("`xcodebuild` not found — this host is not a macOS+Xcode worker.");
  }
  if (res.code !== 0) {
    // A real build failure is a genuine code-under-test failure (not retryable).
    throw new Error(`xcodebuild failed (exit ${res.code}):\n${res.stderr.slice(-2000)}`);
  }
  // Built .app path under DerivedData/Build/Products/Debug-iphonesimulator/<Scheme>.app
  return path.join(derived, "Build", "Products", "Debug-iphonesimulator", `${scheme}.app`);
}

async function bootSimulator(opts: IosVerifyOptions): Promise<string> {
  const device = opts.simulatorDevice ?? "iPhone 15";
  // Create-or-reuse a simulator and boot it. `simctl` is idempotent enough that
  // booting an already-booted device just warns.
  const list = await sh("xcrun", ["simctl", "list", "devices", "available", "--json"], opts.workdir, 60_000);
  if (list.code === 127) {
    throw new RetryableError("`xcrun simctl` not found — this host is not a macOS+Xcode worker.");
  }

  // TODO(app): pick/parse the UDID for `device` from the JSON. For the stub we
  // boot by name, which simctl supports for unique device names.
  const boot = await sh("xcrun", ["simctl", "boot", device], opts.workdir, 120_000);
  // exit 149/already-booted is fine; only a hard error is fatal.
  if (boot.code !== 0 && !/Booted|current state: Booted/.test(boot.stderr)) {
    throw new RetryableError(`simulator boot failed for "${device}": ${boot.stderr.slice(-500)}`);
  }
  return device;
}

async function installApp(appPath: string, device: string, opts: IosVerifyOptions): Promise<void> {
  const res = await sh("xcrun", ["simctl", "install", device, appPath], opts.workdir, 120_000);
  if (res.code !== 0) {
    throw new Error(`simctl install failed: ${res.stderr.slice(-500)}`);
  }
}

async function runMaestroFlow(
  flowYaml: string,
  index: number,
  opts: IosVerifyOptions,
): Promise<string[]> {
  // Write the flow, run Maestro pointing screenshots at artifactDir.
  const flowPath = path.join(opts.artifactDir, `flow-${index}.yaml`);
  await fs.writeFile(flowPath, flowYaml, "utf8");

  // `maestro test <flow>` runs against the booted simulator. Screenshots from
  // `takeScreenshot:` land in the CWD by default; we point Maestro at artifactDir.
  const res = await sh(
    "maestro",
    ["test", flowPath, "--format", "junit", "--output", path.join(opts.artifactDir, `maestro-${index}.xml`)],
    opts.artifactDir,
    opts.perCriterionTimeoutMs ?? 5 * 60_000,
  );

  if (res.code === 127) {
    throw new RetryableError("`maestro` CLI not found on the Mac worker (install maestro).");
  }
  if (res.code !== 0) {
    // Maestro non-zero = an assertion failed = the criterion is NOT satisfied.
    throw new Error(`maestro flow failed:\n${res.stdout.slice(-1500)}\n${res.stderr.slice(-500)}`);
  }

  // Collect screenshot artifacts produced by this flow.
  const entries = await fs.readdir(opts.artifactDir).catch(() => [] as string[]);
  return entries
    .filter((f) => f.endsWith(".png"))
    .map((f) => path.join(opts.artifactDir, f));
}

// ---------------------------------------------------------------------------
// Verdict normalization
// ---------------------------------------------------------------------------

function buildVerdict(
  status: "pass" | "fail" | "retryable",
  checked: CheckedCriterion[],
  artifactLinks: string[],
  summary: string,
  failureType: string | null,
): Verdict {
  return VerdictSchema.parse({
    surface: "ios",
    status,
    failureType,
    artifactLinks,
    summary,
    checkedCriteria: checked,
  } satisfies Verdict);
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Verify an iOS work packet by building, booting a simulator, and driving the
 * app through each acceptance criterion as a user would.
 *
 * MUST run on macOS (Xcode + Simulator). On any other host it short-circuits to
 * a `retryable` Verdict (failureType "wrong_host_os") so the dispatcher reroutes
 * to a Mac worker instead of recording a false failure.
 */
export async function verifyIos(packet: WorkPacket, opts: IosVerifyOptions): Promise<Verdict> {
  const artifactLinks: string[] = [];
  const checked: CheckedCriterion[] = [];
  await fs.mkdir(opts.artifactDir, { recursive: true });

  // --- Host guard: bail early & retryable if not on macOS. ---
  if (os.platform() !== "darwin") {
    return buildVerdict(
      "retryable",
      [],
      [],
      "iOS verification requires a macOS host (Xcode + Simulator); current host is " +
        `${os.platform()}. Reroute this packet to a Mac worker (EC2 mac*.metal).`,
      "wrong_host_os",
    );
  }

  const driver = opts.driver ?? "maestro";
  const bundleId = opts.bundleId ?? "com.example.myapp"; // TODO(app): set real bundle id.

  try {
    // 1. build
    const appPath = await xcodebuildApp(opts);
    // 2. boot + install
    const device = await bootSimulator(opts);
    await installApp(appPath, device, opts);

    // 3+4. drive each criterion, capturing screenshots.
    for (let i = 0; i < packet.acceptanceCriteria.length; i++) {
      const criterion = packet.acceptanceCriteria[i] ?? "";

      if (driver === "xcuitest") {
        // TODO(app): invoke your XCUITest target via `xcodebuild test` and parse
        // the .xcresult. Left unimplemented; prefer Maestro for cross-criterion
        // declarative flows.
        checked.push({
          criterion,
          passed: false,
          detail: "XCUITest driver not yet wired; set driver:'maestro' or implement the xcodebuild-test path.",
        });
        continue;
      }

      const flow = maestroFlowForCriterion(criterion, bundleId);
      if (flow === null) {
        checked.push({
          criterion,
          passed: false,
          detail: "No Maestro flow mapped for this criterion (maestroFlowForCriterion returned null).",
        });
        continue;
      }

      try {
        const shots = await runMaestroFlow(flow, i, opts);
        for (const s of shots) {
          const link = opts.publishArtifact ? await opts.publishArtifact(s) : s;
          if (!artifactLinks.includes(link)) artifactLinks.push(link);
        }
        checked.push({
          criterion,
          passed: true,
          detail: `Maestro flow passed; ${shots.length} screenshot(s) captured.`,
        });
      } catch (err) {
        if (err instanceof RetryableError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        checked.push({ criterion, passed: false, detail: msg });
      }
    }

    const anyChecked = checked.length > 0;
    const allPassed = anyChecked && checked.every((c) => c.passed);
    if (allPassed) {
      return buildVerdict(
        "pass",
        checked,
        artifactLinks,
        `All ${checked.length} acceptance criteria passed in the iOS Simulator.`,
        null,
      );
    }
    const failedCount = checked.filter((c) => !c.passed).length;
    return buildVerdict(
      "fail",
      checked,
      artifactLinks,
      `${failedCount}/${checked.length} acceptance criteria failed in the iOS Simulator.`,
      "acceptance_criteria_failed",
    );
  } catch (err) {
    const retryable = err instanceof RetryableError;
    const msg = err instanceof Error ? err.message : String(err);
    return buildVerdict(
      retryable ? "retryable" : "fail",
      checked,
      artifactLinks,
      retryable
        ? `iOS verification could not run (transient/environmental): ${msg}`
        : `iOS verification crashed: ${msg}`,
      retryable ? "environment_unavailable" : "verifier_crash",
    );
  }
}
