// What the package saw while it ran, for the checks in
// `@absolutejs/metering/health`: sinks, storage, deliveries to a collector,
// lost usage, values that aren't numbers and tenants over their budget.
//
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. No tenants, names or error text
// are kept.

export type MeteringHealthSeries =
  | "alerts"
  | "delivery"
  | "sinks"
  | "storage"
  | "values";

/** A failure's meaning. Refused credentials last until someone acts. */
export type MeteringFailureKind =
  | "credentials"
  | "busy"
  | "timeout"
  | "down"
  | "rejected"
  | "error";

export type MeteringHealthEvent = {
  at: number;
  /** The part, so each is judged by itself. Never a tenant. */
  key: string;
  kind: MeteringFailureKind | "success";
  ok: boolean;
};

export type MeteringHealthCounts = { failed: number; ok: number };
export type ReporterGauge = () => { limit: number; pending: number };
export type MeterGauge = () => { tenants: number; tripped: number };

type MeteringHealthLog = {
  /** Every outcome by minute: events are spaced and capped, shares are not. */
  counts: Map<string, Map<number, MeteringHealthCounts>>;
  lastSuccess: Map<string, number>;
  /** Held weakly: a meter nobody disposed must still be collected. */
  meters: Set<WeakRef<MeterGauge>>;
  reporters: Set<WeakRef<ReporterGauge>>;
  series: Map<MeteringHealthSeries, MeteringHealthEvent[]>;
  waiting: Map<symbol, { series: MeteringHealthSeries; startedAt: number }>;
};

const MINUTE = 60_000;
const RETENTION_MS = 60 * MINUTE;
const MAX_EVENTS = 500;
const SUCCESS_SPACING_MS = 1_000;
const USAGE = "usage:events";
const STATE = Symbol.for("@absolutejs/metering/health-log");

const isLog = (value: unknown): value is MeteringHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "reporters") instanceof Set;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: MeteringHealthLog = {
    counts: new Map(),
    lastSuccess: new Map(),
    meters: new Set(),
    reporters: new Set(),
    series: new Map(),
    waiting: new Map(),
  };
  Reflect.set(globalThis, STATE, fresh);

  return fresh;
};

const log = sharedLog();

const count = (
  name: string,
  added: Partial<MeteringHealthCounts>,
  when: number,
) => {
  const minutes = log.counts.get(name) ?? new Map();
  log.counts.set(name, minutes);
  const minute = Math.floor(when / MINUTE) * MINUTE;
  let counts = minutes.get(minute);
  if (!counts) {
    counts = { failed: 0, ok: 0 };
    minutes.set(minute, counts);
    for (const at of minutes.keys())
      if (at < when - RETENTION_MS) minutes.delete(at);
  }
  counts.failed += added.failed ?? 0;
  counts.ok += added.ok ?? 0;
};

const append = (series: MeteringHealthSeries, event: MeteringHealthEvent) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
  log.series.set(series, events);
};

/** Success events are spaced a second apart, but the first one after a failure
 *  is always kept: "in a row" must mean nothing worked in between. */
export const recordMeteringSuccess = (
  series: MeteringHealthSeries,
  key: string,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { ok: 1 }, when);
  const last = log.lastSuccess.get(name);
  if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
  log.lastSuccess.set(name, when);
  append(series, { at: when, key, kind: "success", ok: true });
};

export const recordMeteringProblem = (
  series: MeteringHealthSeries,
  key: string,
  kind: MeteringFailureKind,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { failed: 1 }, when);
  log.lastSuccess.delete(name);
  append(series, { at: when, key, kind, ok: false });
};

/** Usage events that reached their destination, or never will. */
export const recordUsageEvents = (
  kept: number,
  lost: number,
  when = Date.now(),
) => count(USAGE, { failed: lost, ok: kept }, when);

const read = (value: unknown, name: string): unknown =>
  value instanceof Object ? Reflect.get(value, name) : undefined;

export const meteringFailureKind = (error: unknown): MeteringFailureKind => {
  const text = ["name", "code", "message"]
    .map((name) => read(error, name))
    .filter((part) => typeof part === "string")
    .join(" ");
  const status = Number(read(error, "status") ?? read(error, "statusCode"));
  const state = String(read(error, "errno") ?? read(error, "code") ?? "");
  if (
    status === 401 ||
    status === 403 ||
    /^(?:28\w{3}|42501)$/u.test(state) ||
    /password authentication failed|permission denied|unauthori[sz]ed/iu.test(
      text,
    )
  )
    return "credentials";
  if (
    status === 429 ||
    /^53\w{3}$/u.test(state) ||
    /rate.?limit|too many (?:requests|clients|connections)/iu.test(text)
  )
    return "busy";
  if (
    status === 408 ||
    state === "57014" ||
    /TimeoutError|ETIMEDOUT|timed? ?out/iu.test(text)
  )
    return "timeout";
  if (
    (status >= 500 && status < 600) ||
    /^(?:08|57P)/u.test(state) ||
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|ConnectionRefused|fetch failed|unable to connect|connection (?:closed|ended|terminated)|CONNECTION_/iu.test(
      text,
    )
  )
    return "down";
  if (status >= 400 && status < 500) return "rejected";

  return "error";
};

export const recordMeteringFailure = (
  series: MeteringHealthSeries,
  key: string,
  error: unknown,
) => recordMeteringProblem(series, key, meteringFailureKind(error));

/** Note that something started; call the result when it is over. */
export const startMeteringWait = (series: MeteringHealthSeries) => {
  const wait = Symbol(series);
  log.waiting.set(wait, { series, startedAt: Date.now() });

  return () => void log.waiting.delete(wait);
};

/* The caller keeps the gauge alive for as long as it lives itself. */
const gauges = <Reading>(set: Set<WeakRef<() => Reading>>) => {
  const readings: Reading[] = [];
  for (const reference of set) {
    const gauge = reference.deref();
    if (gauge) readings.push(gauge());
    else set.delete(reference);
  }

  return readings;
};
const track = <Gauge extends WeakKey>(
  set: Set<WeakRef<Gauge>>,
  gauge: Gauge,
) => {
  const reference = new WeakRef(gauge);
  set.add(reference);

  return () => void set.delete(reference);
};
export const trackReporter = (gauge: ReporterGauge) =>
  track(log.reporters, gauge);
export const trackMeter = (gauge: MeterGauge) => track(log.meters, gauge);
export const reporterGauges = () => gauges(log.reporters);
export const meterGauges = () => gauges(log.meters);

const countsSince = (name: string, since: number) => {
  const total: MeteringHealthCounts = { failed: 0, ok: 0 };
  for (const [minute, counts] of log.counts.get(name) ?? []) {
    if (minute + MINUTE <= since) continue;
    total.failed += counts.failed;
    total.ok += counts.ok;
  }

  return total;
};
export const meteringCounts = (
  series: MeteringHealthSeries,
  key: string,
  since: number,
) => countsSince(`${series}:${key}`, since);
export const usageEventsSince = (since: number) => countsSince(USAGE, since);

export const meteringWaitingSince = (series: MeteringHealthSeries) =>
  [...log.waiting.values()]
    .filter((wait) => wait.series === series)
    .map((wait) => wait.startedAt);

export const meteringHealthEvents = (series: MeteringHealthSeries) => {
  const oldest = Date.now() - RETENTION_MS;

  return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

/** Forget everything recorded, for tests. */
export const clearMeteringHealthLog = () => {
  log.counts.clear();
  log.lastSuccess.clear();
  log.meters.clear();
  log.reporters.clear();
  log.series.clear();
  log.waiting.clear();
};
