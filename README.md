# @absolutejs/metering

Meter handler, process and AI usage per tenant. Use a dedicated file on persistent storage for one Bun host, or PostgreSQL for shared writers.

```ts
import { Database } from "bun:sqlite";
import { createMeter, createSqliteMeterLedger } from "@absolutejs/metering";

const db = new Database("usage.sqlite");
const ledger = createSqliteMeterLedger(db);
const meter = createMeter({
  ledger,
  budgets: { "*": { requests: 50000 } },
  rollingBudgets: {
    "*": [{ dimension: "requests", windowMs: 60000, limit: 500 }],
  },
});
const result = await meter.record({
  tenant: "team",
  source: "gateway",
  eventId: "request-42",
  at: 1735689600000,
  type: "handler",
  durationMs: 4,
  cpuMs: 1,
  ok: true,
});
const usage = await meter.usage("team");
const allowed = await meter.allow("team");
await meter.dispose();
db.close();
```

## Migrating from 0.9 and earlier

1. Stop legacy writers at a recorded boundary. Archive snapshots and reconcile prior invoices independently. An aggregate snapshot cannot reconstruct individual identities. Replay authoritative events with their original timestamps and stable IDs, or start an explicitly new accounting period. Never import both totals and their underlying events.
2. For PostgreSQL, apply `METER_POSTGRES_SCHEMA` once in a dedicated schema, then pass `createPostgresMeterLedger(createPostgresTransactionRunner(pool))`. Import the runner from `@absolutejs/reliability` and use a pg Pool. Use one consistent search path, READ COMMITTED transactions and a primary connection. Custom ledgers must initialize and serialize the tenant row before invoking the callback once and commit atomically. Keep direct table access restricted. Back up the entire ledger together.
3. Await record, usage, allow, tripped, rollingSum and all administrative calls. An unawaited promise is truthy. Gate before serving, handle storage failure explicitly and retain inputs for retry. Admission reads do not reserve future capacity. Configuration reads budget and rollingFor are synchronous. Replace global tenant enumeration with your authorized directory.
4. Supply tenant, source, eventId and integer epoch milliseconds for every event. Never regenerate identity or time on retry. The same identity and payload returns duplicate. Conflicting payloads reject. Check issue even on duplicates. CPU observations require a unique processId per incarnation and baseline:true on its first sample. Subsequent increases belong to the interval containing the later sample. Out-of-order, decreasing and missing or repeated baseline readings are held for review. Avoid counting the same CPU through two priced dimensions.
5. Replace consoleSink, createDurableSink and sinks with destinations configured identically on every writer. Each accepted event commits one row per configured destination. An empty list stores usage only. Changes affect future events. Keep existing IDs and modes available until drained.

## Operations

Schedule `await meter.drain(tenant, destinationId, 50)` per tenant and destination with backoff. Supply each destination as `{id, mode, async send({event, delta, idempotencyKey, signal}) { /* await durable acceptance */ }}`. Use mode `"durable-idempotency"` only when the receiver permanently deduplicates the supplied key and identical payload across restarts. Other receivers use `"review"`. Failures stop that ordered batch. Subsequent drains retry keyed sends. Inspect `pending(tenant, afterSequence)` for blocked or expired manual claims. Independently ensure the attempt has settled before calling `reviewDelivery({tenant, destination, sequence, token, decision:"confirm", confirmedSettled:true, actor, reason})`. Choose replay only after confirming no effect. An abort cannot establish that. Dispose waits for in-flight work. Unsent rows survive shutdown.

Authorize operator actions outside the package and derive actor from authenticated context. `reset({tenant,id,actor,reason})` records the current cumulative baseline. Use a new ID per approved period. Replaying a reset never advances it. Lifetime totals, seals and rolling evidence survive. A rolling window includes both endpoints. Health checks from `@absolutejs/metering/health` describe recent local activity. Query the ledger to make decisions.

Use `reconcile(tenant,{start,end})` to replay and compare stored contributions, counters and totals. Review `issues(tenant, afterSequence)` before sealing a completed half-open interval. Call `reviewUsage({tenant,sequence,actor,reason})` to exclude, or include an approved `adjustment:{at,amounts:{processCpuMs:3}}` for an incremental correction in an open period. Account for later cumulative readings before adding usage. Each decision is final. A late event stays attached to its original timestamp for review. Never mutate a sealed invoice. Retain event and decision history for reconciliation and plan for full tenant replay during sealing.

```ts
const receipt = await meter.seal(tenant, { start, end });
const invoice = computeInvoice({ ...receipt, plan }); // @absolutejs/billing
```

## Workload diagnostics

Import createWorkloadMeterReporter from `@absolutejs/metering/reporter`. Supply ledger, tenant, stable sourceId, endpoint (HTTPS or local loopback), token and durableIdempotency:true. Await record or handlerMetrics with eventId and at. Use route templates and avoid personal data. Keep a source bound to one collector and tenant. Cursor allocation and wire events commit together. The collector must authenticate the source, deduplicate each cursor durably, reject changed content and return 2xx with `{"source_id":"s","acknowledgedRequestCursor":42}` matching the exact final cursor after contiguous commit. Never skip a rejected row. Investigate a blocked collector before the bounded backlog fills. New writes reject at capacity. Flush and dispose reject missing acknowledgements. Restart with the same ledger and source to resume.

The Elysia plugin from `@absolutejs/metering/elysia` records each physical request after response. A crash before that hook commits can lose a diagnostic. For billable operations, persist stable event identity with the business operation and retry until acknowledged.

Run `bun run check:package` and `bash scripts/test-postgres.sh` (Docker, disposable loopback database) to verify a change.
