# Skill: ts-backend-conventions

Org conventions for our TypeScript backend services. Apply these to any
backend change. They mirror what our review pass enforces — following them is
how you get an `approve` instead of `revise_and_retry`.

## Layering

Three layers, dependencies point **inward only** (routes → service → repo):

```
route (HTTP / transport)   →  validate input, map to/from DTOs, no business logic
service (use-case logic)   →  the actual rules; transport-agnostic, testable
repository (data access)   →  the only layer that talks to the DB/external APIs
```

- A **route handler must not** call the DB directly — it calls a service.
- A **service must not** import `express`/`fastify` types or read `req`/`res`.
- A **repository** returns domain objects, never raw ORM rows leaking upward.

## Error handling

- All thrown errors are typed: extend the shared `AppError` base.
  **Never `throw "string"` and never `throw new Error("...")`** in service/repo
  code — use a typed subclass (`NotFoundError`, `ValidationError`, `ConflictError`).
- Services throw domain errors; a single route-layer error middleware maps them
  to HTTP status codes. Do not hand-write `res.status(404)` in handlers.
- Validate every external input with **zod** at the route boundary. Parse, don't
  trust. Internal calls pass already-validated types.

```ts
// route
const body = CreateInvoiceSchema.parse(req.body); // throws ValidationError on bad input
const invoice = await invoiceService.create(body);
res.json(invoice);

// service
async create(input: CreateInvoiceInput): Promise<Invoice> {
  const customer = await this.customers.byId(input.customerId);
  if (!customer) throw new NotFoundError("customer", input.customerId);
  return this.invoices.insert(toInvoice(input, customer));
}
```

## Naming

- **Files:** `kebab-case.ts` (`invoice-service.ts`, `create-invoice.dto.ts`).
- **Types/classes:** `PascalCase`. **Functions/vars:** `camelCase`.
- **Suffix by role:** `*Service`, `*Repository`, `*Schema` (zod), `*Dto`,
  `*Error`.
- Async functions read as verbs: `fetchInvoice`, `markRefunded` — not `invoice()`.
- Booleans are predicates: `isPaid`, `hasRefund`, `canRetry`.

## Async & types

- `async/await` only; no raw `.then()` chains.
- No `any`. If a type is unknown at a boundary, use `unknown` and narrow with zod.
- Functions that can fail return a value or throw a typed error — do not return
  `null` to mean "error". `null` means "legitimately absent".

## Test expectations

- Every new service method has a **unit test** colocated as
  `<name>.test.ts` next to the source file.
- Tests use the project runner (`vitest`); mock the repository layer, never the
  real DB, in unit tests.
- Cover the **happy path + at least one failure path** (the typed error).
- A PR that adds backend logic with **no test** will be flagged by review. New
  files should not lower coverage below the repo threshold.

## Anti-patterns (review will flag these)

- Business logic in a route handler.
- `catch (e) {}` swallowing errors silently — at minimum log with context and
  rethrow or map.
- DB access outside a repository.
- `console.log` left in committed code — use the shared structured logger.
- Importing one service's repository from another service. Cross-service reads
  go through the owning service's public methods.
