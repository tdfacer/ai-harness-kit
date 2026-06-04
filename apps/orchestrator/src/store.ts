import { type Task } from "@harness/contracts";

/**
 * TaskStore — the durable record of every task threading the pipeline.
 *
 * The control plane depends on this interface, not on a concrete backend.
 * The default {@link InMemoryTaskStore} is fine for local dev and tests.
 *
 * TODO(prod): swap for an RDS Postgres-backed store in prod; see infra/. The
 * implementation must preserve append-only event semantics and survive process
 * restarts (lost context is expensive context — Playbook §3, principle 10).
 */
export interface TaskStore {
  /** Persist a brand-new task. Throws if the id already exists. */
  create(task: Task): Promise<Task>;
  /** Fetch a task by id, or null if absent. */
  get(id: string): Promise<Task | null>;
  /** List tasks, newest-first. */
  list(): Promise<Task[]>;
  /**
   * Apply a partial update to a task. The `id` and `packet` are immutable and
   * ignored if present in `patch`. Returns the updated task, or null if absent.
   */
  update(id: string, patch: Partial<Task>): Promise<Task | null>;
}

/**
 * In-memory implementation. Insertion order is preserved; `list()` reverses it
 * so the most recently created task comes first.
 */
export class InMemoryTaskStore implements TaskStore {
  private readonly tasks = new Map<string, Task>();

  async create(task: Task): Promise<Task> {
    if (this.tasks.has(task.id)) {
      throw new Error(`Task ${task.id} already exists`);
    }
    this.tasks.set(task.id, task);
    return task;
  }

  async get(id: string): Promise<Task | null> {
    return this.tasks.get(id) ?? null;
  }

  async list(): Promise<Task[]> {
    return [...this.tasks.values()].reverse();
  }

  async update(id: string, patch: Partial<Task>): Promise<Task | null> {
    const existing = this.tasks.get(id);
    if (!existing) return null;

    // id and packet are immutable; never let a patch rewrite them.
    const { id: _ignoredId, packet: _ignoredPacket, ...safePatch } = patch;
    const updated: Task = { ...existing, ...safePatch, id: existing.id, packet: existing.packet };
    this.tasks.set(id, updated);
    return updated;
  }
}
