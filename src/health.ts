/**
 * `@absolutejs/metering/health` — metering's own health checks, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it: what it is called, what a failure means, and whether the public sees it.
 * All of them are for the team: people using the app notice none of this.
 *
 *   const checker = createHealthChecker({ checks: createMeteringHealthChecks() });
 *
 * Nothing to wire. Quiet is never broken, and one tenant over its own budget
 * never counts.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  meterGauges,
  meteringCounts,
  meteringHealthEvents,
  meteringWaitingSince,
  reporterGauges,
  usageEventsSince,
  type MeteringFailureKind,
  type MeteringHealthEvent,
  type MeteringHealthSeries,
} from "./healthLog";

export { clearMeteringHealthLog, type MeteringHealthEvent } from "./healthLog";

export type MeteringHealthCheckName =
  | "metering_storage"
  | "metering_delivery"
  | "metering_lost_usage"
  | "metering_backlog"
  | "metering_sinks"
  | "metering_budget_alerts"
  | "metering_values"
  | "metering_budgets";

export type MeteringHealthOptions = {
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 5 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3.
   *  Refused credentials fail at once. */
  failAfter?: number;
  /** Share of writes or deliveries failing that warns. Default 0.01. */
  warnShare?: number;
  /** Share of tenants over their budget that warns. Default 0.5. */
  warnTrippedShare?: number;
  /** A write or delivery unanswered for this long warns. Default 1 min. */
  stuckAfterMs?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly MeteringHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<
    Record<MeteringHealthCheckName, Partial<HealthDescription>>
  >;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/metering";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PERCENT = 100;
const DEFAULT_WINDOW_MS = 5 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_STUCK_MS = MINUTE;
const DEFAULT_FAIL_AFTER = 3;
const DEFAULT_WARN_SHARE = 0.01;
const DEFAULT_WARN_TRIPPED = 0.5;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;
/* Fewer events or tenants say little about a share. */
const MANY_TO_JUDGE = 20;
const BACKLOG_WARN = 0.5;
const BACKLOG_FAIL = 0.9;

const REASONS: Partial<Record<MeteringFailureKind, string>> = {
  busy: ": it is turning requests away",
  credentials: ": the key or password is refused",
  down: ": it can't be reached",
  rejected: ": it refuses what is sent",
  timeout: ": it doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly MeteringHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

const percent = (share: number) => Math.round(share * PERCENT * 10) / 10;

const reason = (events: readonly MeteringHealthEvent[]) => {
  const [first] = events;

  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

export const createMeteringHealthChecks = (
  options: MeteringHealthOptions = {},
) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const warnShare = options.warnShare ?? DEFAULT_WARN_SHARE;
  const warnTripped = options.warnTrippedShare ?? DEFAULT_WARN_TRIPPED;
  const stuckAfterMs = options.stuckAfterMs ?? DEFAULT_STUCK_MS;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: MeteringHealthCheckName,
    description: Omit<HealthDescription, "audience">,
    check: () => CheckResult,
  ) => {
    if (excluded.has(name)) return;
    const audience = options.describe?.[name]?.audience ?? "team";
    checks.push({
      check: async () => graced(check()),
      describe: {
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: MeteringHealthSeries,
    words: { failed: string; working: string },
  ) => {
    const since = now() - windowMs;
    const events = meteringHealthEvents(series).filter(
      (event) => event.at >= since,
    );
    const steps = [...new Set(events.map((event) => event.key))].map((key) => {
      const own = events.filter((event) => event.key === key);
      const counts = meteringCounts(series, key, since);

      return {
        counts,
        failures: own.filter((event) => !event.ok),
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = steps.toSorted((a, b) => b.row.length - a.row.length);
    const stuck = meteringWaitingSince(series).filter(
      (startedAt) => now() - startedAt >= stuckAfterMs,
    ).length;
    const observed = {
      failures: steps.reduce((sum, step) => sum + step.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      stuck,
      successes: steps.reduce((sum, step) => sum + step.counts.ok, 0),
      windowMs,
    };
    const lasting = worst.find(({ row }) => row.at(-1)?.kind === "credentials");
    if (lasting)
      return verdict(
        "fail",
        `${words.failed}${reason(lasting.row.slice(-1))}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${words.failed} ${plural(longest.row.length, "time")} in a row${reason(longest.row)}`,
        observed,
      );
    const message = (step: (typeof steps)[number]) =>
      `${words.failed} ${plural(step.counts.failed, "time")} in the last ${windowMs / MINUTE} min${reason(step.failures)}`;
    const broken = steps.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    const some = steps.find(
      ({ failures, share }) => failures.length > 0 && share >= warnShare,
    );
    if (some) return verdict("warn", message(some), observed);
    if (stuck > 0)
      return verdict(
        "warn",
        `${words.failed}: ${stuck} unanswered for over ${Math.round(stuckAfterMs / 1_000)} seconds`,
        observed,
      );

    return verdict("pass", words.working, observed);
  };

  add(
    "metering_storage",
    {
      impact: "partial_outage",
      summary:
        "Usage can't be saved. What isn't saved is never billed and is missing from reports.",
      title: "Saving usage",
    },
    () =>
      judge("storage", {
        failed: "Saving usage failed",
        working: "Usage is being saved",
      }),
  );

  add(
    "metering_delivery",
    {
      impact: "degraded",
      summary:
        "Usage isn't reaching the host that collects it. It waits here, and new writes are rejected once the queue is full.",
      title: "Sending usage to the host",
    },
    () =>
      judge("delivery", {
        failed: "Sending usage failed",
        working: "Usage reaches the host",
      }),
  );

  add(
    "metering_lost_usage",
    {
      impact: "degraded",
      summary:
        "Check rejected writes and retry them using the original identity.",
      title: "Lost usage",
    },
    () => {
      const { failed, ok } = usageEventsSince(now() - HOUR);
      const share = failed / Math.max(1, failed + ok);
      const observed = { kept: ok, lost: failed, lostPercent: percent(share) };
      if (failed === 0)
        return verdict(
          "pass",
          "No ingestion failures reported in the last hour",
          observed,
        );

      return verdict(
        failed + ok >= MANY_TO_JUDGE && share >= BROKEN_SHARE ? "fail" : "warn",
        `${plural(failed, "usage event")} rejected in the last hour`,
        observed,
      );
    },
  );

  add(
    "metering_backlog",
    {
      impact: "degraded",
      summary:
        "Usage is waiting to be sent faster than it goes out. When the queue is full, new writes are rejected.",
      title: "Usage waiting to be sent",
    },
    () => {
      const fullest = reporterGauges().toSorted(
        (a, b) => b.pending / b.limit - a.pending / a.limit,
      )[0] ?? { limit: 1, pending: 0 };
      const share = fullest.pending / fullest.limit;
      const observed = {
        limit: fullest.limit,
        pending: fullest.pending,
      };
      if (share < BACKLOG_WARN)
        return verdict("pass", "Usage is sent as it comes in", observed);

      return verdict(
        share >= BACKLOG_FAIL ? "fail" : "warn",
        `The queue of usage to send is ${percent(share)}% full`,
        observed,
      );
    },
  );

  add(
    "metering_sinks",
    {
      impact: "degraded",
      summary:
        "Something that receives usage, such as a report or a billing export, misses events.",
      title: "Passing usage on",
    },
    () =>
      judge("sinks", {
        failed: "Passing usage to a sink failed",
        working: "Every sink receives usage",
      }),
  );

  add(
    "metering_budget_alerts",
    {
      impact: "degraded",
      summary:
        "The code that acts when a tenant passes its budget breaks, so nobody is told or stopped.",
      title: "Budget alerts",
    },
    () =>
      judge("alerts", {
        failed: "Acting on a passed budget failed",
        working: "Passed budgets are acted on",
      }),
  );

  add(
    "metering_values",
    {
      impact: "degraded",
      summary: "Invalid usage is rejected before it can change billing.",
      title: "Usage values",
    },
    () => {
      const since = now() - windowMs;
      const bad = ["meter", "reporter"].reduce(
        (sum, key) => sum + meteringCounts("values", key, since).failed,
        0,
      );

      return bad > 0
        ? verdict(
            "warn",
            `${plural(bad, "usage value")} in the last ${windowMs / MINUTE} min was invalid and rejected`,
            { invalid: bad },
          )
        : verdict("pass", "Usage values are numbers", { invalid: 0 });
    },
  );

  add(
    "metering_budgets",
    {
      impact: "degraded",
      summary:
        "Most tenants are over their budget at once and are being stopped. Often a budget is set too low.",
      title: "Tenants over budget",
    },
    () => {
      const readings = meterGauges()
        .filter(({ tenants }) => tenants >= MANY_TO_JUDGE)
        .toSorted((a, b) => b.tripped / b.tenants - a.tripped / a.tenants);
      const worst = readings[0] ?? { tenants: 0, tripped: 0 };
      const share = worst.tripped / Math.max(1, worst.tenants);

      return share >= warnTripped && worst.tenants > 0
        ? verdict(
            "warn",
            `${percent(share)}% of tenants are over their budget`,
            worst,
          )
        : verdict("pass", "Most tenants are within their budget", worst);
    },
  );

  return checks;
};
