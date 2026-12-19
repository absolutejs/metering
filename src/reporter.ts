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
/* The batch itself is refused, so sending it again can't help. */
const REJECTED = new Set([400, 413, 422]);
const MAX_REFUSED = 3;

export type WorkloadMeterInput = {
  at?: number;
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
    bytesIn?: number;
    bytesOut?: number;
    cpuMs: number;
    durationMs: number;
    errorName?: string;
    heapBytes?: number;
    mutationName?: string;
    ok: boolean;
  }) => void;
  record: (event: WorkloadMeterInput) => void;
};

export type WorkloadMeterReporterOptions = {
  batchSize?: number;
  endpoint: string;
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  flushIntervalMs?: number;
  maxPending?: number;
  /** Called when a delivery fails, events are dropped or a value isn't valid.
   *  Recording never throws: a meter must not fail a request. */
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

class DeliveryError extends Error {
  constructor(readonly status: number) {
    super(`Workload meter delivery failed (${status})`);
  }
}

const isRejected = (error: unknown) =>
  error instanceof DeliveryError && REJECTED.has(error.status);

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
  const endpoint = new URL(options.endpoint).toString();
  if (!options.token) throw new Error("Workload meter token is required");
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
  const pending: Omit<WorkloadMeterWireEvent, "cursor">[] = [];
  const names = new Set<string>();
  // Events the collector has. The collector accepts numbers without a gap, so
  // an event gets its number when it is sent, not when it is recorded.
  let delivered = 0;
  let failures = 0;
  let refused = 0;
  let full = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queue = Promise.resolve();
  const handleError = (error: unknown) => {
    try {
      options.onError?.(error);
    } catch (hookError) {
      console.error("[meter] reporter onError threw:", hookError);
    }
  };
  const gauge = () => ({ limit: maxPending, pending: pending.length });
  const untrack = trackReporter(gauge);

  const retryDelay = () =>
    failures === 0
      ? flushIntervalMs
      : Math.min(
          LAST_RETRY_MS,
          Math.max(flushIntervalMs, FIRST_RETRY_MS * 2 ** (failures - 1)),
        );
  const schedule = () => {
    if (timer || disposed || pending.length === 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      void flush().catch(handleError);
    }, retryDelay());
    timer.unref?.();
  };
  const send = async (events: typeof pending) => {
    const done = startMeteringWait("delivery");
    try {
      const response = await request(endpoint, {
        body: JSON.stringify({
          events: events.map((event, index) => ({
            ...event,
            cursor: delivered + index + 1,
          })),
          source_id: options.sourceId,
        }),
        headers: {
          authorization: `Bearer ${options.token}`,
          "content-type": "application/json",
        },
        method: "POST",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new DeliveryError(response.status);
      recordMeteringSuccess("delivery", "collector");
    } catch (error) {
      // A refused batch is halved first; only what is left then is a failure.
      if (events.length === 1 || !isRejected(error))
        recordMeteringFailure("delivery", "collector", error);
      throw error;
    } finally {
      done();
    }
  };
  /* One event the collector refuses must not hold up the rest: halve the batch
   * until it is alone, then leave it out. */
  const deliver = async () => {
    let size = batchSize;
    while (pending.length > 0) {
      const events = pending.slice(0, size);
      try {
        await send(events);
      } catch (error) {
        if (!isRejected(error)) throw error;
        if (events.length > 1) {
          size = Math.ceil(events.length / 2);
          continue;
        }
        // Refusing one after another is the collector, not the events: keep
        // them, and try again later.
        if (refused >= MAX_REFUSED) throw error;
        refused += 1;
        pending.shift();
        recordUsageEvents(0, 1);
        handleError(error);
        size = batchSize;
        continue;
      }
      pending.splice(0, events.length);
      delivered += events.length;
      refused = 0;
      recordUsageEvents(events.length, 0);
      size = batchSize;
    }
  };
  const flush = async () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    const run = queue
      .catch(() => undefined)
      .then(async () => {
        try {
          await deliver();
          failures = 0;
          full = false;
        } catch (error) {
          failures += 1;
          throw error;
        } finally {
          schedule();
        }
      });
    queue = run;
    await run;
  };
  const valid = (value: number | undefined, most = Infinity) => {
    if (value === undefined) return 0;
    if (Number.isFinite(value) && value >= 0)
      return Math.min(most, Math.round(value));
    recordMeteringProblem("values", "reporter", "error");
    handleError(
      new Error("Workload meter values must be finite and non-negative"),
    );

    return 0;
  };
  const nameFor = (name: string) => {
    const clean = cleanName(name);
    if (names.has(clean)) return clean;
    if (names.size >= MAX_NAMES) return OTHER_NAMES;
    names.add(clean);

    return clean;
  };
  const record = (input: WorkloadMeterInput) => {
    if (disposed) return;
    const method = input.method?.toUpperCase();
    // The collector has no name for other methods, and no app serves them.
    if (method !== undefined && !METHODS.has(method)) return;
    if (pending.length >= maxPending) {
      recordUsageEvents(0, 1);
      // Once, not for every event until it recovers.
      if (!full)
        handleError(
          new Error(
            "Workload meter pending-event limit reached; new events are dropped",
          ),
        );
      full = true;
      return;
    }
    const errorName = input.errorName && cleanErrorName(input.errorName);
    const at = input.at ?? Date.now();
    pending.push({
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
      name: nameFor(input.name),
      ok: input.ok,
      ...(input.statusCode === undefined
        ? {}
        : { status_code: input.statusCode }),
    });
    // After a failure the retry's own timer decides, not every new event.
    if (failures === 0 && pending.length === batchSize)
      void flush().catch(handleError);
    else schedule();
  };

  return {
    dispose: async () => {
      disposed = true;
      try {
        await flush();
      } finally {
        recordUsageEvents(0, pending.length);
        untrack();
      }
    },
    flush,
    handlerMetrics: (record_) =>
      record({
        bytesIn: record_.bytesIn,
        bytesOut: record_.bytesOut,
        cpuMs: record_.cpuMs,
        durationMs: record_.durationMs,
        errorName: record_.errorName,
        heapBytes: record_.heapBytes,
        kind: "handler",
        name: record_.mutationName ?? "anonymous",
        ok: record_.ok,
      }),
    record,
  };
};
