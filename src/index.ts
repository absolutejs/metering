import {
  apply,
  contribution,
  encode,
  freshUsage,
  issue,
  name,
  number,
  type Adjustment,
  type MeterEvent,
  type Period,
  type Usage,
  type Counter,
  type Budget,
  type RollingBudget,
  type RollingDimension,
  type BreachReason,
} from "./events";
import { delivery, type Destination } from "./outbox";
import type { MeterLedger, Query } from "./ledger";
import {
  recordMeteringFailure,
  recordMeteringSuccess,
  recordMeteringProblem,
  trackMeter,
  recordUsageEvents,
  startMeteringWait,
} from "./healthLog";
export * from "./events";
export * from "./ledger";
export type { Destination, DeliveryReview } from "./outbox";

export type MeterOptions = {
  ledger: MeterLedger;
  destinations?: Destination[];
  deliveryTimeoutMs?: number;
  clock?: () => number;
  budgets?: Record<string, Budget>;
  rollingBudgets?: Record<string, RollingBudget[]>;
  onBreach?: (breach: BreachReason) => void | Promise<void>;
};
export type UsageReview = {
  tenant: string;
  sequence: number;
  actor: string;
  reason: string;
  adjustment?: { at: number; amounts: Adjustment["amounts"] };
};
export type Receipt = {
  tenant: string;
  period: Period;
  usage: Usage;
  events: number;
  sealedAt: number;
};
export type Meter = ReturnType<typeof createMeter>;
const rolling = [
  "requests",
  "errors",
  "cpuMs",
  "bytesEgress",
  "aiRequests",
  "aiInputTokens",
  "aiOutputTokens",
  "aiCostMicros",
];
const dimensions = [...rolling, "processCpuMs", "hibernationGbSeconds"];
const parse = (text: unknown) => JSON.parse(String(text));
async function totals(q: Query, tenant: string) {
  const [row] = await q("SELECT * FROM meter_totals WHERE tenant=?", tenant);
  if (!row) throw Error("Usage state missing");
  const revision = Number(row.revision);
  number(revision);
  const usage: Usage = row.totals === null ? freshUsage() : parse(row.totals);
  for (const k of Object.keys(freshUsage()) as (keyof Usage)[])
    number(usage[k], 0, false);
  return { revision, usage };
}
async function replay(q: Query, tenant: string, p: Period, now: number) {
  const all = freshUsage(),
    usage = freshUsage(),
    counters = new Map<string, Counter>();
  let seq = 0,
    events = 0,
    unresolved = 0;
  for (;;) {
    const rows = await q(
      "SELECT e.*,d.seq AS reviewed,a.seq AS linked FROM meter_events e LEFT JOIN meter_decisions d ON d.tenant=e.tenant AND d.seq=e.seq LEFT JOIN meter_decisions a ON a.tenant=e.tenant AND a.adjustment=e.seq WHERE e.tenant=? AND e.seq>? ORDER BY e.seq LIMIT 256",
      tenant,
      seq,
    );
    for (const row of rows) {
      const e = parse(row.body) as MeterEvent;
      if (
        ++seq !== Number(row.seq) ||
        encode(e, now) !== row.body ||
        e.tenant !== tenant ||
        e.source !== row.source ||
        e.eventId !== row.eid ||
        e.at !== Number(row.stamp)
      )
        throw Error("Usage history mismatch");
      const inside = e.at >= p.start && e.at < p.end;
      if (row.issue) {
        if (row.delta !== null || e.type === "adjustment")
          throw Error("Invalid review history");
        if (inside && !row.reviewed) unresolved++;
        continue;
      }
      if (e.type === "adjustment" && Number(row.linked) !== e.original)
        throw Error("Unlinked adjustment");
      const key =
        e.type === "observation" ? JSON.stringify([e.source, e.processId]) : "";
      const last = counters.get(key);
      if (issue(e, last)) throw Error("Invalid counter history");
      const delta = contribution(e, last);
      if (JSON.stringify(delta) !== row.delta)
        throw Error("Usage contribution mismatch");
      if (e.type === "observation")
        counters.set(key, { cpu: e.cpuMs, stamp: e.at });
      apply(all, delta);
      if (inside) {
        apply(usage, delta);
        events++;
      }
    }
    if (rows.length < 256) break;
  }
  const stored = await totals(q, tenant);
  if (
    seq !== stored.revision ||
    JSON.stringify(all) !== JSON.stringify(stored.usage)
  )
    throw Error("Ledger reconciliation failed");
  const baselines = await q(
    "SELECT * FROM meter_counters WHERE tenant=?",
    tenant,
  );
  if (
    counters.size !== baselines.length ||
    baselines.some((b) => {
      const c = counters.get(JSON.stringify([b.source, b.process]));
      return !c || c.cpu !== Number(b.cpu) || c.stamp !== Number(b.stamp);
    })
  )
    throw Error("Counter reconciliation failed");
  return { usage, events, unresolved };
}
export function createMeter(options: MeterOptions) {
  const { ledger, clock = Date.now, onBreach } = options;
  if ("sinks" in options || "snapshot" in options || "restore" in options)
    throw Error("Migrate old sinks and snapshots before recording");
  if (
    typeof clock !== "function" ||
    (onBreach !== undefined && typeof onBreach !== "function")
  )
    throw Error("Invalid meter callback");
  for (const map of [options.budgets, options.rollingBudgets])
    if (
      map !== undefined &&
      (!map || Object.getPrototypeOf(map) !== Object.prototype)
    )
      throw Error("Invalid budget map");
  if (typeof ledger?.transaction !== "function")
    throw Error("A durable meter ledger is required");
  const budgets = structuredClone(options.budgets ?? {});
  const windows = structuredClone(options.rollingBudgets ?? {});
  const destinations = (options.destinations ?? []).map((d) => ({ ...d }));
  const outbox = delivery(
    ledger,
    destinations,
    clock,
    options.deliveryTimeoutMs ?? 10000,
  );
  for (const limits of Object.values(budgets)) {
    if (!limits || Object.getPrototypeOf(limits) !== Object.prototype)
      throw Error("Invalid budget");
    for (const [key, n] of Object.entries(limits)) {
      if (!dimensions.includes(key)) throw Error("Invalid budget dimension");
      number(n, 0, false);
    }
  }
  for (const rules of Object.values(windows)) {
    if (!Array.isArray(rules)) throw Error("Invalid rolling rules");
    const keys = new Set<string>();
    for (const rule of rules) {
      const key = rule.dimension + ":" + rule.windowMs;
      if (!rolling.includes(rule.dimension) || keys.has(key))
        throw Error("Invalid or duplicate rolling budget");
      keys.add(key);
      number(rule.windowMs, 1);
      number(rule.limit, Number.MIN_VALUE, false);
    }
  }
  const choose = <T>(group: Record<string, T>, tenant: string, fallback: T) =>
    Object.hasOwn(group, tenant)
      ? group[tenant]!
      : Object.hasOwn(group, "*")
        ? group["*"]!
        : fallback;
  const sum = async (
    q: Query,
    t: string,
    key: RollingDimension,
    ms: number,
    at: number,
  ) => {
    number(ms, 1);
    if (!rolling.includes(key)) throw Error("Invalid rolling dimension");
    let total = 0,
      cursor = 0;
    for (;;) {
      const rows = await q(
        "SELECT delta,seq FROM meter_events WHERE tenant=? AND stamp>=? AND stamp<=? AND issue IS NULL AND seq>? ORDER BY seq LIMIT 256",
        t,
        at - ms,
        at,
        cursor,
      );
      for (const row of rows) {
        total += parse(row.delta)[key] ?? 0;
        cursor = Number(row.seq);
      }
      if (rows.length < 256) return total;
    }
  };
  const breach = async (
    q: Query,
    tenant: string,
    u: Usage,
    at: number,
  ): Promise<BreachReason | undefined> => {
    const [reset] = await q(
      "SELECT baseline FROM meter_resets WHERE tenant=? ORDER BY seq DESC LIMIT 1",
      tenant,
    );
    const base = reset ? parse(reset.baseline) : freshUsage();
    for (const [k, v] of Object.entries(choose(budgets, tenant, {}))) {
      const dimension = k as keyof Budget,
        limit = v as number,
        observed = u[dimension] - base[dimension];
      if (observed >= limit) return { tenant, at, dimension, limit, observed };
    }
    for (const { dimension, windowMs, limit } of choose(windows, tenant, [])) {
      const observed = await sum(q, tenant, dimension, windowMs, at);
      if (observed >= limit)
        return { tenant, at, dimension, windowMs, limit, observed };
    }
  };
  const flags = new Map<string, boolean>();
  const gauge = () => ({
    tenants: flags.size,
    tripped: [...flags.values()].filter(Boolean).length,
  });
  const untrack = trackMeter(gauge);
  let closed = false;
  const work = new Set<Promise<unknown>>();
  const run = <T>(task: () => Promise<T>) => {
    if (closed) return Promise.reject<T>(Error("Meter closed"));
    const p = task();
    work.add(p);
    void p.then(
      () => work.delete(p),
      () => work.delete(p),
    );
    return p;
  };
  const record = async (input: MeterEvent, review?: UsageReview) => {
    let e = structuredClone(input);
    if (
      !review &&
      (e.type === "adjustment" || e.source === "@meter/adjustments")
    )
      throw Error("Use reviewUsage for adjustments");
    const tenant = e.tenant;
    let body: string;
    try {
      body = encode(e, clock());
      e = parse(body);
    } catch (error) {
      recordMeteringProblem("values", "meter", "error");
      throw error;
    }
    const finish = startMeteringWait("storage");
    try {
      const result = await ledger.transaction(tenant, async (q) => {
        const now = clock();
        number(now);
        if (review) await verifyIssue(q, review);
        const [prior] = await q(
          "SELECT seq,body,issue FROM meter_events WHERE tenant=? AND source=? AND eid=?",
          tenant,
          e.source,
          e.eventId,
        );
        if (prior) {
          if (prior.body !== body) throw Error("Usage identity conflict");
          return {
            sequence: Number(prior.seq),
            status: "duplicate" as const,
            issue: prior.issue,
            alert: undefined,
            blocked: undefined,
          };
        }
        const { revision, usage } = await totals(q, tenant);
        const sequence = revision + 1;
        number(sequence, 1);
        const [sealed] = await q(
          "SELECT lo FROM meter_periods WHERE tenant=? AND lo<=? AND hi>?",
          tenant,
          e.at,
          e.at,
        );
        let last: Counter | undefined;
        if (e.type === "observation") {
          const [row] = await q(
            "SELECT stamp,cpu FROM meter_counters WHERE tenant=? AND source=? AND process=?",
            tenant,
            e.source,
            e.processId,
          );
          if (row) last = { stamp: Number(row.stamp), cpu: Number(row.cpu) };
        }
        if (review) {
          if (sealed) throw Error("Adjust only open periods");
          await decide(q, review, sequence, now);
        }
        const problem = sealed ? "late" : issue(e, last);
        const before = await breach(q, tenant, usage, now);
        const delta = problem ? null : contribution(e, last);
        await q(
          "INSERT INTO meter_events VALUES(?,?,?,?,?,?,?,?)",
          tenant,
          e.source,
          e.eventId,
          sequence,
          e.at,
          body,
          delta ? JSON.stringify(delta) : null,
          problem ?? null,
        );
        if (delta) {
          apply(usage, delta);
          if (e.type === "observation")
            await q(
              "INSERT INTO meter_counters VALUES(?,?,?,?,?) ON CONFLICT(tenant,source,process) DO UPDATE SET stamp=excluded.stamp,cpu=excluded.cpu",
              tenant,
              e.source,
              e.processId,
              e.at,
              e.cpuMs,
            );
          for (const d of destinations)
            await q(
              "INSERT INTO meter_outbox(tenant,dest,seq,mode,state) VALUES(?,?,?,?,'pending')",
              tenant,
              d.id,
              sequence,
              d.mode,
            );
        }
        await q(
          "UPDATE meter_totals SET revision=?,totals=? WHERE tenant=?",
          sequence,
          JSON.stringify(usage),
          tenant,
        );
        const after = await breach(q, tenant, usage, now);
        return {
          sequence,
          status: problem ? ("review" as const) : ("accepted" as const),
          issue: problem ?? null,
          alert: before ? undefined : after,
          blocked: !!after,
        };
      });
      recordMeteringSuccess("storage", "ledger");
      if (result.status !== "duplicate") recordUsageEvents(1, 0);
      if (result.blocked !== undefined) {
        flags.set(tenant, result.blocked);
        if (flags.size > 10000) flags.delete(flags.keys().next().value!);
      }
      if (result.alert && onBreach) {
        try {
          await onBreach(result.alert);
          recordMeteringSuccess("alerts", "onBreach");
        } catch (error) {
          recordMeteringFailure("alerts", "onBreach", error);
        }
      }
      return {
        status: result.status,
        sequence: result.sequence,
        issue: result.issue,
      };
    } catch (error) {
      recordUsageEvents(0, 1);
      recordMeteringFailure("storage", "ledger", error);
      throw error;
    } finally {
      finish();
    }
  };
  const read = <T>(tenant: string, f: (q: Query) => Promise<T>) =>
    run(async () => {
      name(tenant);
      return ledger.transaction(tenant, f);
    });
  const check = async (tenant: string) => {
    const result = await read(tenant, async (q) => {
      const now = clock();
      number(now);
      return breach(q, tenant, (await totals(q, tenant)).usage, now);
    });
    if (flags.has(tenant)) flags.set(tenant, !!result);
    return result;
  };
  const verifyIssue = async (q: Query, r: UsageReview) => {
    const [issue] = await q(
      "SELECT seq FROM meter_events WHERE tenant=? AND seq=? AND issue IS NOT NULL",
      r.tenant,
      r.sequence,
    );
    if (!issue) throw Error("No flagged event");
    if (
      (
        await q(
          "SELECT seq FROM meter_decisions WHERE tenant=? AND seq=?",
          r.tenant,
          r.sequence,
        )
      ).length
    )
      throw Error("Already reviewed");
  };
  const decide = (q: Query, r: UsageReview, next: number | null, now: number) =>
    q(
      "INSERT INTO meter_decisions VALUES(?,?,?,?,?,?)",
      r.tenant,
      r.sequence,
      r.actor,
      r.reason,
      now,
      next,
    );
  const reviewUsage = async (input: UsageReview) => {
    const r = structuredClone(input);
    name(r.tenant);
    name(r.actor);
    name(r.reason);
    number(r.sequence, 1);
    if (r.adjustment !== undefined)
      return record(
        {
          type: "adjustment",
          eventId: String(r.sequence),
          source: "@meter/adjustments",
          tenant: r.tenant,
          at: r.adjustment.at,
          amounts: r.adjustment.amounts,
          original: r.sequence,
        },
        r,
      );
    return ledger.transaction(r.tenant, async (q) => {
      await verifyIssue(q, r);
      const now = clock();
      number(now);
      await decide(q, r, null, now);
      return { status: "excluded" as const };
    });
  };
  const period = (tenant: string, { start, end }: Period, seal: boolean) =>
    read(tenant, async (q) => {
      number(start);
      number(end, start + 1);
      const at = clock();
      number(at);
      if (end > at) throw Error("Period still open");
      const [prior] = await q(
        "SELECT * FROM meter_periods WHERE tenant=? AND lo<? AND hi>?",
        tenant,
        end,
        start,
      );
      if (prior && (Number(prior.lo) !== start || Number(prior.hi) !== end))
        throw Error("Overlapping billing period");
      const { usage, events, unresolved } = await replay(
        q,
        tenant,
        { start, end },
        at,
      );
      const receipt: Receipt = {
        tenant,
        period: { start, end },
        usage,
        events,
        sealedAt: prior ? parse(prior.receipt).sealedAt : at,
      };
      if (prior && JSON.stringify(receipt) !== prior.receipt)
        throw Error("Sealed usage mismatch");
      if (seal && !prior) {
        if (unresolved) throw Error("Review flagged usage before sealing");
        await q(
          "INSERT INTO meter_periods VALUES(?,?,?,?)",
          tenant,
          start,
          end,
          JSON.stringify(receipt),
        );
      }
      return { receipt, unresolved, sealed: !!prior || seal };
    });
  return {
    record: (e: Exclude<MeterEvent, Adjustment>) => run(() => record(e)),
    usage: (tenant: string) =>
      read(tenant, async (q) => {
        const t = await totals(q, tenant);
        return t.revision ? t.usage : null;
      }),
    budget: (t: string) => structuredClone(choose(budgets, t, {})),
    rollingFor: (t: string) => structuredClone(choose(windows, t, [])),
    allow: async (t: string) => !(await check(t)),
    tripped: async (t: string) => !!(await check(t)),
    rollingSum: (t: string, k: RollingDimension, ms: number) =>
      read(t, (q) => sum(q, t, k, ms, clock())),
    seal: async (t: string, p: Period) => (await period(t, p, true)).receipt,
    reconcile: (t: string, p: Period) => period(t, p, false),
    reviewUsage: (review: UsageReview) => run(() => reviewUsage(review)),
    reset: ({
      tenant,
      id,
      actor,
      reason,
    }: {
      tenant: string;
      id: string;
      actor: string;
      reason: string;
    }) =>
      read(tenant, async (q) => {
        name(id);
        name(actor);
        name(reason);
        const [prior] = await q(
          "SELECT * FROM meter_resets WHERE tenant=? AND id=?",
          tenant,
          id,
        );
        if (prior) {
          if (prior.actor !== actor || prior.reason !== reason)
            throw Error("Reset conflict");
          return Number(prior.seq);
        }
        const { revision, usage } = await totals(q, tenant);
        const now = clock();
        number(now);
        await q(
          "INSERT INTO meter_resets VALUES(?,?,?,?,?,?,?)",
          tenant,
          id,
          actor,
          reason,
          revision,
          now,
          JSON.stringify(usage),
        );
        return revision;
      }),
    issues: (t: string, after = 0) =>
      read(t, async (q) => {
        number(after);
        return (
          await q(
            "SELECT e.* FROM meter_events e LEFT JOIN meter_decisions d ON d.tenant=e.tenant AND d.seq=e.seq WHERE e.tenant=? AND e.issue IS NOT NULL AND e.seq>? AND d.seq IS NULL ORDER BY e.seq LIMIT 200",
            t,
            after,
          )
        ).map((row) => ({
          event: parse(row.body) as MeterEvent,
          sequence: Number(row.seq),
          issue: String(row.issue),
        }));
      }),
    drain: (...args: Parameters<typeof outbox.drain>) =>
      run(() => outbox.drain(...args)),
    pending: (...args: Parameters<typeof outbox.pending>) =>
      run(() => outbox.pending(...args)),
    reviewDelivery: (...args: Parameters<typeof outbox.reviewDelivery>) =>
      run(() => outbox.reviewDelivery(...args)),
    async dispose() {
      closed = true;
      await Promise.allSettled([...work]);
      untrack();
    },
  };
}
