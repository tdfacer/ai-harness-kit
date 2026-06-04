import { Langfuse } from "langfuse";
import {
  langfuseConfigFromEnv,
  LangfuseTracer,
  NoopTracer,
  type LangfuseClient,
  type Tracer,
} from "@harness/observability";

/**
 * Build the harness tracer (Playbook Stage 8 — "you can't improve what you don't
 * trace"). The orchestrator owns observability: workers report everything back
 * over HTTP, so this is the single place that emits to Langfuse.
 *
 * If LANGFUSE_* env is set we construct a real `langfuse` client and adapt it to
 * the observability package's small structural {@link LangfuseClient} (that
 * package stays dependency-light and never imports `langfuse`, so the adapter
 * lives here). Otherwise we fall back to a no-op tracer — the kit runs fine with
 * no observability config.
 *
 * Env:
 *   LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY, LANGFUSE_BASE_URL
 *   (e.g. http://localhost:3000 for a local Langfuse, or the cloud URL).
 */
export function buildTracer(): Tracer {
  const cfg = langfuseConfigFromEnv();
  if (!cfg) return new NoopTracer();

  const lf = new Langfuse({
    publicKey: cfg.publicKey,
    secretKey: cfg.secretKey,
    baseUrl: cfg.baseUrl,
  });

  // Adapt the real client to the structural interface the tracer codes against.
  const client: LangfuseClient = {
    trace(args) {
      const t = lf.trace(args);
      return {
        id: t.id,
        span(a) {
          const s = t.span(a);
          return {
            id: s.id,
            update(u) {
              s.update(u);
            },
            end(e) {
              s.end(e);
            },
          };
        },
        update(u) {
          t.update(u);
        },
        score(a) {
          t.score(a);
        },
      };
    },
    flushAsync() {
      return lf.flushAsync();
    },
  };

  // eslint-disable-next-line no-console
  console.log(`[orchestrator] Langfuse tracing enabled → ${cfg.baseUrl}`);
  return new LangfuseTracer(client);
}
