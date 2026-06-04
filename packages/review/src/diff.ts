/**
 * Diff parsing utilities shared by the policy and semantic review layers.
 *
 * The review pass operates on a unified diff (`git diff` output). We parse it
 * once into a structured shape so the deterministic policy checks and the
 * semantic prompt both work from the same view of "what changed".
 */

/** One file's worth of changes inside a unified diff. */
export interface DiffFile {
  /** Post-change path (the `b/` side), or the `a/` side for deletions. */
  path: string;
  /** True when the file is newly created in this diff. */
  isNew: boolean;
  /** True when the file is deleted in this diff. */
  isDeleted: boolean;
  /** Added lines (without the leading `+`). */
  addedLines: string[];
  /** Removed lines (without the leading `-`). */
  removedLines: string[];
}

/** A parsed unified diff. */
export interface ParsedDiff {
  files: DiffFile[];
}

const DIFF_HEADER = /^diff --git a\/(.+?) b\/(.+)$/;
const NEW_FILE = /^new file mode/;
const DELETED_FILE = /^deleted file mode/;
const RENAME_TO = /^rename to (.+)$/;
const PLUS_PATH = /^\+\+\+ b\/(.+)$/;
const MINUS_PATH = /^--- a\/(.+)$/;

/**
 * Parse a unified diff string into structured per-file changes.
 *
 * Tolerant of partial / malformed diffs: anything it cannot classify is simply
 * skipped rather than throwing, because the review pass must never crash on
 * weird executor output.
 */
export function parseDiff(diff: string): ParsedDiff {
  const files: DiffFile[] = [];
  let current: DiffFile | null = null;

  const lines = diff.split("\n");
  for (const line of lines) {
    const header = DIFF_HEADER.exec(line);
    if (header) {
      if (current) files.push(current);
      const bPath = header[2] ?? header[1] ?? "";
      current = {
        path: bPath,
        isNew: false,
        isDeleted: false,
        addedLines: [],
        removedLines: [],
      };
      continue;
    }
    if (!current) continue;

    if (NEW_FILE.test(line)) {
      current.isNew = true;
      continue;
    }
    if (DELETED_FILE.test(line)) {
      current.isDeleted = true;
      continue;
    }
    const renameTo = RENAME_TO.exec(line);
    if (renameTo?.[1]) {
      current.path = renameTo[1];
      continue;
    }
    const plus = PLUS_PATH.exec(line);
    if (plus?.[1] && plus[1] !== "/dev/null") {
      current.path = plus[1];
      continue;
    }
    const minus = MINUS_PATH.exec(line);
    if (minus) {
      // Keep b-path if we already have one; only used to detect deletions.
      continue;
    }
    // Hunk content. Ignore the +++/--- headers handled above.
    if (line.startsWith("+") && !line.startsWith("+++")) {
      current.addedLines.push(line.slice(1));
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      current.removedLines.push(line.slice(1));
    }
  }
  if (current) files.push(current);
  return { files };
}

/** Source-file extensions we consider "code that should have tests". */
const SOURCE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".py",
  ".go",
  ".rb",
  ".java",
  ".kt",
  ".swift",
  ".rs",
  ".c",
  ".cc",
  ".cpp",
  ".cs",
  ".php",
  ".scala",
];

/** Heuristic: does this path look like a test file? */
export function isTestPath(path: string): boolean {
  const p = path.toLowerCase();
  return (
    /(^|\/)(tests?|__tests__|spec|specs)\//.test(p) ||
    /\.(test|spec)\.[a-z]+$/.test(p) ||
    /_test\.[a-z]+$/.test(p) ||
    /test_.*\.[a-z]+$/.test(p)
  );
}

/** Heuristic: is this a source-code file (vs docs, config, lockfiles)? */
export function isSourcePath(path: string): boolean {
  if (isTestPath(path)) return false;
  return SOURCE_EXTENSIONS.some((ext) => path.toLowerCase().endsWith(ext));
}
