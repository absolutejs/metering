export type HandlerMeterEvent = {
  type: "handler";
  /** Tenant id — the bill-payer for this event. */
  tenant: string;
  /** Mutation name (forwarded from sync's `defineMutation`). */
  mutationName?: string;
  /** Wall-clock duration from call entry to result resolution (ms). */
  durationMs: number;
  /** Sandbox CPU time (ms). Sub-millisecond runs round to 0. */
  cpuMs: number;
  /** Peak heap bytes the handler reached during the call. */
  heapBytes?: number;
  /** Bytes the handler returned to its caller (response payload). */
  bytesOut?: number;
  /** Bytes the caller sent in (request payload). */
  bytesIn?: number;
  /** `true` on success; `false` if the handler threw. */
  ok: boolean;
  /** Error name on failure (e.g. `TimeoutError`, `MemoryLimitError`). */
  errorName?: string;
  /** When the event happened (`Date.now()`). */
  at?: number;
};

export type ProcessMeterEventType =
  | "adopt"
  | "spawn"
  | "restored"
  | "ready"
  | "idle-kill"
  | "lru-evict"
  | "exit";

export type ProcessMeterEvent = {
  type: "process";
  /** Tenant id — same key the runtime uses. */
  tenant: string;
  /** Which lifecycle transition this is. */
  transition: ProcessMeterEventType;
  /** Cold-start duration for `spawn`/`ready`; how long the process was alive for `exit`. */
  durationMs?: number;
  /** Approximate RSS (bytes) at the moment of the transition, if known. */
  rssBytes?: number;
  /** Hibernation footprint in GB-seconds added by this transition (computed by the caller for `idle-kill`/`lru-evict`). */
  hibernationGbSeconds?: number;
  /** Process exit code, when applicable. */
  exitCode?: number | null;
  at?: number;
};

/**
 * Periodic CPU + RSS observation, one per running tenant per
 * `observeIntervalMs` (default 30s). Matches `@absolutejs/runtime@0.1.0`'s
 * `RuntimeMetricEvent` of type `'observation'`. `cpuMs` is the cumulative
 * process CPU since spawn (NOT a delta) — the meter computes the delta
 * since the previous observation to charge correctly.
 */
export type ObservationMeterEvent = {
  type: "observation";
  processId: string;
  baseline?: boolean;
  tenant: string;
  /** Cumulative process CPU ms since spawn. */
  cpuMs: number;
  /** Resident set size in bytes at observation time. */
  rssBytes: number;
  at?: number;
};

export type AIMeterEvent = {
  type: "ai";
  tenant: string;
  /** Optional provider correlation ID. */
  requestId?: string;
  provider?: string;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
  durationMs: number;
  turns?: number;
  toolCalls?: number;
  /** Caller-calculated monetary cost in millionths of its billing currency. */
  costMicros?: number;
  ok: boolean;
  stopReason?: string;
  at?: number;
};

export type UsageInput =
  | HandlerMeterEvent
  | ProcessMeterEvent
  | ObservationMeterEvent
  | AIMeterEvent;

export type Usage = {
  /** Total handler calls counted for this tenant. */
  requests: number;
  /** Of those, how many threw. */
  errors: number;
  /** Sum of `cpuMs` across all handler events (sandbox CPU only). */
  cpuMs: number;
  /**
   * Cumulative process CPU ms derived from observation deltas. This is
   * usually >= `cpuMs` because it includes host work outside the sandbox.
   * Source of truth for billing CPU on the host process.
   */
  processCpuMs: number;
  /** Sum of `durationMs` across all handler events (wall-clock, not CPU). */
  durationMs: number;
  /** Sum of `bytesOut` across all handler events. */
  bytesEgress: number;
  /** Sum of `bytesIn` across all handler events. */
  bytesIngress: number;
  /** Sum of `hibernationGbSeconds` across all process events. */
  hibernationGbSeconds: number;
  /** Max `heapBytes` observed across all handler events. */
  heapBytesPeak: number;
  /** Max `rssBytes` observed across all observation events. */
  processRssBytesPeak: number;
  /** Spawn count (process events with `transition === 'spawn'`). */
  spawns: number;
  aiRequests: number;
  aiErrors: number;
  aiInputTokens: number;
  aiOutputTokens: number;
  aiCacheReadInputTokens: number;
  aiCacheWriteInputTokens: number;
  aiDurationMs: number;
  aiTurns: number;
  aiToolCalls: number;
  aiCostMicros: number;
  /** Wall-clock of the most recent event of any kind. */
  lastAt: number;
  /** Wall-clock of the most recent observation event. */
  lastObservationAt: number;
};

export const freshUsage = (): Usage => ({
  aiCacheReadInputTokens: 0,
  aiCacheWriteInputTokens: 0,
  aiCostMicros: 0,
  aiDurationMs: 0,
  aiErrors: 0,
  aiInputTokens: 0,
  aiOutputTokens: 0,
  aiRequests: 0,
  aiToolCalls: 0,
  aiTurns: 0,
  bytesEgress: 0,
  bytesIngress: 0,
  cpuMs: 0,
  durationMs: 0,
  errors: 0,
  heapBytesPeak: 0,
  hibernationGbSeconds: 0,
  lastAt: 0,
  lastObservationAt: 0,
  processCpuMs: 0,
  processRssBytesPeak: 0,
  requests: 0,
  spawns: 0,
});

export type Budget = Partial<{
  aiRequests: number;
  aiInputTokens: number;
  aiOutputTokens: number;
  aiCostMicros: number;
  cpuMs: number;
  processCpuMs: number;
  bytesEgress: number;
  requests: number;
  errors: number;
  hibernationGbSeconds: number;
}>;

export type RollingDimension =
  | "requests"
  | "errors"
  | "cpuMs"
  | "bytesEgress"
  | "aiRequests"
  | "aiInputTokens"
  | "aiOutputTokens"
  | "aiCostMicros";

export type RollingBudget = {
  dimension: RollingDimension;
  windowMs: number;
  limit: number;
};

export type BreachReason = {
  tenant: string;
  dimension: keyof Budget | RollingDimension;
  limit: number;
  observed: number;
  at: number;
  /** Set when the breach came from a rolling budget rather than a cumulative one. */
  windowMs?: number;
};

export type Adjustment = {
  tenant: string;
  type: "adjustment";
  original: number;
  amounts: Partial<Omit<Usage, "lastAt" | "lastObservationAt">>;
};
export type MeterEvent = (UsageInput | Adjustment) & {
  at: number;
  source: string;
  eventId: string;
};
export type Period = { start: number; end: number };
export function name(s: unknown): asserts s is string {
  if (
    typeof s !== "string" ||
    !s.trim() ||
    s !== s.trim() ||
    s.length > 512 ||
    s.includes("\0") ||
    !s.isWellFormed()
  )
    throw Error("Invalid metering identity");
}
export function number(
  n: unknown,
  min = 0,
  integer = true,
): asserts n is number {
  if (
    typeof n !== "number" ||
    !Number.isFinite(n) ||
    n < min ||
    n > Number.MAX_SAFE_INTEGER ||
    (integer && !Number.isSafeInteger(n))
  )
    throw Error("Invalid usage value");
}
const fields = {
  adjustment: ["original", "amounts"],
  handler: [
    "durationMs",
    "cpuMs",
    "heapBytes",
    "bytesOut",
    "bytesIn",
    "ok",
    "errorName",
    "mutationName",
  ],
  process: [
    "transition",
    "durationMs",
    "rssBytes",
    "hibernationGbSeconds",
    "exitCode",
  ],
  ai: [
    "requestId",
    "provider",
    "model",
    "inputTokens",
    "outputTokens",
    "cacheReadInputTokens",
    "cacheWriteInputTokens",
    "durationMs",
    "turns",
    "toolCalls",
    "costMicros",
    "ok",
    "stopReason",
  ],
  observation: ["processId", "baseline", "cpuMs", "rssBytes"],
};
export function encode(event: MeterEvent, now: number) {
  name(event.tenant);
  name(event.source);
  name(event.eventId);
  number(event.at);
  number(now);
  if (
    typeof event.type !== "string" ||
    event.at > now ||
    !Object.hasOwn(fields, event.type)
  )
    throw Error("Invalid usage time or kind");
  if (event.type === "adjustment") {
    number(event.original, 1);
    if (
      !event.amounts ||
      typeof event.amounts !== "object" ||
      Array.isArray(event.amounts) ||
      !Object.keys(event.amounts).length
    )
      throw Error("Missing adjustment");
    for (const [k, v] of Object.entries(event.amounts)) {
      if (!Object.hasOwn(freshUsage(), k) || k.startsWith("last"))
        throw Error("Invalid adjustment dimension");
      number(
        v,
        0,
        ![
          "durationMs",
          "aiDurationMs",
          "cpuMs",
          "processCpuMs",
          "hibernationGbSeconds",
        ].includes(k),
      );
    }
  } else if (event.type === "observation") {
    name(event.processId);
    number(event.cpuMs, 0, false);
    number(event.rssBytes);
  } else if (event.type === "process") {
    if (
      ![
        "adopt",
        "spawn",
        "restored",
        "ready",
        "idle-kill",
        "lru-evict",
        "exit",
      ].includes(event.transition)
    )
      throw Error("Invalid transition");
  } else {
    if (typeof event.ok !== "boolean") throw Error("Missing usage outcome");
    number(event.durationMs, 0, false);
    if (event.type === "ai") {
      number(event.inputTokens);
      number(event.outputTokens);
    } else number(event.cpuMs, 0, false);
  }
  const body: Record<string, unknown> = {};
  for (const k of Object.keys(event).sort()) {
    const v = Reflect.get(event, k);
    if (v === undefined) continue;
    if (!["type", "tenant", "source", "eventId", "at"].includes(k)) {
      if (!fields[event.type].includes(k)) throw Error("Unknown usage field");
      if (event.type === "adjustment" && k === "amounts") {
        body[k] = Object.fromEntries(
          Object.entries(event.amounts).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        );
        continue;
      } else if (k === "transition") {
        body[k] = v;
        continue;
      } else if (
        [
          "requestId",
          "provider",
          "model",
          "stopReason",
          "mutationName",
          "errorName",
          "processId",
        ].includes(k)
      )
        name(v);
      else if (["ok", "baseline"].includes(k)) {
        if (typeof v !== "boolean") throw Error("Invalid usage flag");
      } else if (k === "exitCode") {
        if (v !== null && !Number.isSafeInteger(v))
          throw Error("Invalid exit code");
      } else
        number(
          v,
          0,
          !["durationMs", "cpuMs", "hibernationGbSeconds"].includes(k),
        );
    }
    body[k] = v;
  }
  return JSON.stringify(body);
}
export type Counter = { stamp: number; cpu: number };
export function issue(e: MeterEvent, last?: Counter) {
  if (e.type !== "observation") return;
  if (!last) return e.baseline ? undefined : "missing-baseline";
  if (e.baseline) return "repeated-baseline";
  if (e.at <= last.stamp) return "out-of-order";
  if (e.cpuMs < last.cpu) return "regression";
}
export function contribution(e: MeterEvent, last?: Counter) {
  const d: Partial<Usage> = { lastAt: e.at };
  switch (e.type) {
    case "adjustment":
      Object.assign(d, e.amounts);
      break;
    case "handler":
      Object.assign(d, {
        requests: 1,
        errors: e.ok ? 0 : 1,
        cpuMs: e.cpuMs,
        durationMs: e.durationMs,
        bytesIngress: e.bytesIn ?? 0,
        bytesEgress: e.bytesOut ?? 0,
        heapBytesPeak: e.heapBytes ?? 0,
      });
      break;
    case "ai":
      Object.assign(d, {
        aiRequests: 1,
        aiErrors: e.ok ? 0 : 1,
        aiInputTokens: e.inputTokens,
        aiOutputTokens: e.outputTokens,
        aiDurationMs: e.durationMs,
        aiCostMicros: e.costMicros ?? 0,
        aiTurns: e.turns ?? 0,
        aiToolCalls: e.toolCalls ?? 0,
        aiCacheReadInputTokens: e.cacheReadInputTokens ?? 0,
        aiCacheWriteInputTokens: e.cacheWriteInputTokens ?? 0,
      });
      break;
    case "observation":
      d.processCpuMs = last ? e.cpuMs - last.cpu : 0;
      d.lastObservationAt = e.at;
      d.processRssBytesPeak = e.rssBytes;
      break;
    case "process":
      d.spawns = e.transition === "spawn" ? 1 : 0;
      d.hibernationGbSeconds = e.hibernationGbSeconds ?? 0;
  }
  return d;
}
export function apply(u: Usage, d: Partial<Usage>) {
  for (const key of Object.keys(d) as (keyof Usage)[]) {
    const n = d[key]!;
    number(n, 0, false);
    u[key] =
      key.endsWith("Peak") || key.startsWith("last")
        ? Math.max(u[key], n)
        : u[key] + n;
    number(u[key], 0, false);
  }
  return u;
}
