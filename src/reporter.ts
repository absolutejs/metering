import type { MeterLedger } from "./ledger";
import { name, number } from "./events";
import {
  recordMeteringFailure,
  recordMeteringProblem,
  recordMeteringSuccess,
  recordUsageEvents,
  startMeteringWait,
  trackReporter,
} from "./healthLog";

const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_FLUSH_INTERVAL_MS = 250;
const DEFAULT_MAX_PENDING = 1_000;
const DEFAULT_TIMEOUT_MS = 10_000;
const FIRST_RETRY_MS = 1_000;
const LAST_RETRY_MS = 60_000;
/* What the hosted collector accepts; anything else it refuses. */
const MAX_MS = 3_600_000;
const MAX_NAME_LENGTH = 128;
const MAX_NAMES = 200;
const OTHER_NAMES = "other";
const METHODS = new Set([
  "DELETE",
  "GET",
  "HEAD",
  "OPTIONS",
  "PATCH",
  "POST",
  "PUT",
]);
export type WorkloadMeterInput = {
  at: number;
  eventId: string;
  bytesIn?: number;
  bytesOut?: number;
  cpuMs?: number;
  durationMs: number;
  errorName?: string;
  heapBytes?: number;
  kind: "handler" | "request";
  method?: string;
  name: string;
  ok: boolean;
  statusCode?: number;
};

export type WorkloadMeterWireEvent = {
  bytes_in?: number;
  bytes_out?: number;
  cpu_ms: number;
  cursor: number;
  duration_ms: number;
  error_name?: string;
  event_at: string;
  heap_bytes?: number;
  kind: "handler" | "request";
  method?: string;
  name: string;
  ok: boolean;
  status_code?: number;
};

export type WorkloadMeterReporter = {
  dispose: () => Promise<void>;
  flush: () => Promise<void>;
  handlerMetrics: (record: {
    eventId: string;
    at: number;
    bytesIn?: number;
    bytesOut?: number;
    cpuMs: number;
    durationMs: number;
    errorName?: string;
    heapBytes?: number;
    mutationName?: string;
    ok: boolean;
  }) => Promise<number>;
  record: (event: WorkloadMeterInput) => Promise<number>;
};

export type WorkloadMeterReporterOptions = {
  ledger: MeterLedger;
  tenant: string;
  durableIdempotency: true;

  batchSize?: number;
  endpoint: string;
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  flushIntervalMs?: number;
  maxPending?: number;
  /** Failed delivery notifications never expose transport errors. */
  onError?: (error: unknown) => void;
  sourceId: string;
  /** Give up on one delivery after this long and try again. Default 10 s. */
  timeoutMs?: number;
  token: string;
};

const positiveInteger = (
  value: number | undefined,
  fallback: number,
  label: string,
) => {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0)
    throw new Error(`${label} must be a positive integer`);

  return resolved;
};

const cleanName = (name: string) =>
  name.replace(/[^A-Za-z0-9_./:*-]/gu, "_").slice(0, MAX_NAME_LENGTH) ||
  "anonymous";
const cleanErrorName = (name: string) =>
  name
    .replace(/^[^A-Za-z]+/u, "")
    .replace(/[^A-Za-z0-9_.-]/gu, "_")
    .slice(0, MAX_NAME_LENGTH);

export const createWorkloadMeterReporter = (
  options: WorkloadMeterReporterOptions,
): WorkloadMeterReporter => {
  const url = new URL(options.endpoint);
  if (
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      )) ||
    url.username ||
    url.password ||
    url.hash ||
    url.search
  )
    throw Error("Invalid collector endpoint");
  const endpoint = url.href;
  const { tenant, ledger, sourceId, token } = options;
  name(tenant);
  name(sourceId);
  if (
    typeof ledger?.transaction !== "function" ||
    options.durableIdempotency !== true
  )
    throw Error(
      "Durable reporter storage and collector idempotency are required",
    );
  if (
    typeof token !== "string" ||
    !token.trim() ||
    token.trim() !== token ||
    /[\r\n]/u.test(token)
  )
    throw new Error("Workload meter token is required");
  if (!options.sourceId)
    throw new Error("Workload meter source id is required");
  const batchSize = positiveInteger(
    options.batchSize,
    DEFAULT_BATCH_SIZE,
    "batchSize",
  );
  const maxPending = positiveInteger(
    options.maxPending,
    DEFAULT_MAX_PENDING,
    "maxPending",
  );
  const flushIntervalMs = positiveInteger(
    options.flushIntervalMs,
    DEFAULT_FLUSH_INTERVAL_MS,
    "flushIntervalMs",
  );
  const timeoutMs = positiveInteger(
    options.timeoutMs,
    DEFAULT_TIMEOUT_MS,
    "timeoutMs",
  );
  if (batchSize > maxPending)
    throw new Error("batchSize cannot exceed maxPending");
  const request = options.fetch ?? fetch;
  if (
    timeoutMs > 2147483647 ||
    flushIntervalMs > 2147483647 ||
    batchSize > 10000
  )
    throw Error("Invalid delivery bounds");
  let failures = 0,
    disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queue = Promise.resolve();
  let depth = 0;
  const gauge = () => ({ limit: maxPending, pending: depth });
  const untrack = trackReporter(gauge);
  const handleError = () => {
    try {
      void Promise.resolve(
        options.onError?.(
          Error("Metering collector did not acknowledge the batch"),
        ),
      ).catch(() => {});
    } catch {}
  };
  const schedule = () => {
    if (timer || disposed || !depth) return;
    timer = setTimeout(
      () => {
        timer = undefined;
        void flush().catch(handleError);
      },
      failures
        ? Math.min(
            LAST_RETRY_MS,
            Math.max(flushIntervalMs, FIRST_RETRY_MS * 2 ** (failures - 1)),
          )
        : flushIntervalMs,
    );
    timer.unref?.();
  };
  const send = async (events: WorkloadMeterWireEvent[]) => {
    const done = startMeteringWait("delivery");
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const response = await Promise.race([
        request(endpoint, {
          method: "POST",
          body: JSON.stringify({ source_id: sourceId, events }),
          headers: {
            authorization: "Bearer " + token,
            "content-type": "application/json",
          },
          redirect: "error",
          signal,
        }),
        new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => reject(Error("Timeout")), {
            once: true,
          }),
        ),
      ]);
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw Object.assign(Error("Collector refused batch"), {
          status: response.status,
        });
      }
      const reader = response.body?.getReader();
      if (!reader) throw Error("Missing acknowledgement");
      let text = "",
        size = 0;
      const decoder = new TextDecoder();
      const abort = () => {
        void reader.cancel().catch(() => {});
      };
      signal.addEventListener("abort", abort, { once: true });
      try {
        for (;;) {
          signal.throwIfAborted();
          const part = await reader.read();
          if (part.done) break;
          size += part.value.length;
          if (size > 4096) {
            abort();
            throw Error("Oversize acknowledgement");
          }
          text += decoder.decode(part.value, { stream: true });
        }
        signal.throwIfAborted();
      } finally {
        signal.removeEventListener("abort", abort);
      }
      const ack = JSON.parse(text + decoder.decode());
      if (
        ack.acknowledgedRequestCursor !== events.at(-1)!.cursor ||
        ack.source_id !== sourceId
      )
        throw Error("Mismatched acknowledgement");
      recordMeteringSuccess("delivery", "collector");
      recordUsageEvents(events.length, 0);
    } catch (error) {
      recordMeteringFailure("delivery", "collector", error);
      throw Error("Collector acknowledgement failed");
    } finally {
      done();
    }
  };
  const backlog = async (max: number) => {
    const rows = await ledger.transaction(tenant, (q) =>
      q(
        "SELECT cursor_id,body,endpoint FROM meter_reports WHERE tenant=? AND source=? AND sent=0 ORDER BY cursor_id LIMIT ?",
        tenant,
        sourceId,
        max,
      ),
    );
    if (rows.some((row) => row.endpoint !== endpoint))
      throw Error("Collector changed");
    return rows.map(
      (row) =>
        ({
          ...JSON.parse(String(row.body)),
          cursor: Number(row.cursor_id),
        }) as WorkloadMeterWireEvent,
    );
  };
  const deliver = async () => {
    for (let left = maxPending; left > 0; ) {
      const events = await backlog(Math.min(batchSize, left));
      left -= events.length;
      if (!events.length) {
        depth = 0;
        return;
      }
      await send(events);
      const hi = events.at(-1)!.cursor;
      await ledger.transaction(tenant, (q) =>
        q(
          "UPDATE meter_reports SET sent=1 WHERE tenant=? AND source=? AND cursor_id<=?",
          tenant,
          sourceId,
          hi,
        ),
      );
      depth = Math.max(0, depth - events.length);
    }
  };
  const writes = new Set<Promise<number>>();
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    const current = [...writes];
    const run = queue
      .catch(() => {})
      .then(async () => {
        try {
          await Promise.allSettled(current);
          await deliver();
          failures = 0;
        } catch (error) {
          failures++;
          depth = Math.max(depth, 1);
          throw error;
        } finally {
          schedule();
        }
      });
    queue = run;
    return run;
  };
  const store = async (input: WorkloadMeterInput) => {
    name(input.eventId);
    number(input.at);
    if (
      input.at > Date.now() ||
      !["request", "handler"].includes(input.kind) ||
      typeof input.ok !== "boolean"
    )
      throw Error("Invalid diagnostic event");
    for (const key of Object.keys(input))
      if (
        ![
          "at",
          "eventId",
          "bytesIn",
          "bytesOut",
          "cpuMs",
          "durationMs",
          "errorName",
          "heapBytes",
          "kind",
          "method",
          "name",
          "ok",
          "statusCode",
        ].includes(key)
      )
        throw Error("Unknown diagnostic field");
    name(input.name);
    number(input.durationMs, 0, false);
    if (input.method !== undefined) name(input.method);
    if (input.errorName !== undefined) name(input.errorName);
    if (input.statusCode !== undefined) {
      number(input.statusCode, 100);
      if (input.statusCode > 599) throw Error("Invalid status");
    }
    const method = input.method?.toUpperCase();
    if (method && !METHODS.has(method)) throw Error("Invalid method");
    const valid = (n: number | undefined, max = Number.MAX_SAFE_INTEGER) => {
      number(n ?? 0, 0, false);
      return Math.min(Math.round(n ?? 0), max);
    };
    const errorName = input.errorName
      ? cleanErrorName(input.errorName)
      : undefined;
    const at = input.at;
    const payload = {
      ...(input.bytesIn === undefined
        ? {}
        : { bytes_in: valid(input.bytesIn) }),
      ...(input.bytesOut === undefined
        ? {}
        : { bytes_out: valid(input.bytesOut) }),
      cpu_ms: valid(input.cpuMs, MAX_MS),
      duration_ms: valid(input.durationMs, MAX_MS),
      ...(errorName ? { error_name: errorName } : {}),
      event_at: new Date(Number.isFinite(at) ? at : Date.now()).toISOString(),
      ...(input.heapBytes === undefined
        ? {}
        : { heap_bytes: valid(input.heapBytes) }),
      kind: input.kind,
      ...(method ? { method } : {}),
      name: cleanName(input.name),
      ok: input.ok,
      ...(input.statusCode === undefined
        ? {}
        : { status_code: input.statusCode }),
    };
    const original = new Bun.CryptoHasher("sha256")
      .update(
        JSON.stringify(
          Object.fromEntries(
            Object.entries(input).sort(([a], [b]) => (a < b ? -1 : 1)),
          ),
        ),
      )
      .digest("hex");
    const result = await ledger.transaction(tenant, async (q) => {
      const [old] = await q(
        "SELECT * FROM meter_reports WHERE tenant=? AND source=? AND eid=?",
        tenant,
        sourceId,
        input.eventId,
      );
      if (old) {
        if (old.original !== original || old.endpoint !== endpoint)
          throw Error("Reporter identity conflict");
        return { cursor: Number(old.cursor_id) };
      }
      const [state] = await q(
        "SELECT cursor_id AS last_cursor,endpoint,(SELECT COUNT(*) FROM meter_reports WHERE tenant=? AND source=? AND sent=0) AS depth FROM meter_reports WHERE tenant=? AND source=? ORDER BY cursor_id DESC LIMIT 1",
        tenant,
        sourceId,
        tenant,
        sourceId,
      );
      if (state?.endpoint && state.endpoint !== endpoint)
        throw Error("Use a new source for a different endpoint");
      const pending = Number(state?.depth ?? 0);
      if (pending >= maxPending) throw Error("Reporter backlog full");
      const cursor = Number(state?.last_cursor ?? 0) + 1;
      number(cursor, 1);
      const names = await q(
        "SELECT DISTINCT metric FROM meter_reports WHERE tenant=? AND source=? LIMIT 201",
        tenant,
        sourceId,
      );
      if (
        names.length >= MAX_NAMES &&
        !names.some((n) => n.metric === payload.name)
      )
        payload.name = OTHER_NAMES;
      await q(
        "INSERT INTO meter_reports VALUES(?,?,?,?,?,?,?,?,0)",
        tenant,
        sourceId,
        input.eventId,
        cursor,
        endpoint,
        payload.name,
        original,
        JSON.stringify(payload),
      );
      return { cursor, pending: pending + 1 };
    });
    recordMeteringSuccess("storage", "reporter");
    if (result.pending) {
      depth = result.pending;
      if (!failures && depth === batchSize) void flush().catch(handleError);
      else schedule();
    }
    return result.cursor;
  };
  const record = (input: WorkloadMeterInput) => {
    if (disposed) return Promise.reject<number>(Error("Reporter closed"));
    const op = store(structuredClone(input));
    writes.add(op);
    void op.then(
      () => writes.delete(op),
      (error) => {
        writes.delete(op);
        recordUsageEvents(0, 1);
        recordMeteringFailure("storage", "reporter", error);
      },
    );
    return op;
  };
  // Resume any committed backlog even if this process receives no new requests.
  queue = ledger
    .transaction(tenant, async (q) => {
      const [row] = await q(
        "SELECT COUNT(*) AS n FROM meter_reports WHERE tenant=? AND source=? AND sent=0",
        tenant,
        sourceId,
      );
      depth = Number(row?.n);
      schedule();
    })
    .catch((error) => {
      recordUsageEvents(0, 1);
      recordMeteringFailure("storage", "reporter", error);
      depth = 1;
      schedule();
      handleError();
    });
  return {
    dispose: async () => {
      disposed = true;
      try {
        await flush();
      } finally {
        untrack();
      }
    },
    flush,
    record,
    handlerMetrics: (r) =>
      record({
        eventId: r.eventId,
        at: r.at,
        kind: "handler",
        name: r.mutationName ?? "anonymous",
        bytesIn: r.bytesIn,
        bytesOut: r.bytesOut,
        cpuMs: r.cpuMs,
        durationMs: r.durationMs,
        errorName: r.errorName,
        heapBytes: r.heapBytes,
        ok: r.ok,
      }),
  };
};
