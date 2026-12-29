const from = "@absolutejs/metering";
const targets = [
  {
    from,
    name: "createMeter",
    methods: [
      "record",
      "usage",
      "budget",
      "rollingFor",
      "allow",
      "tripped",
      "rollingSum",
      "seal",
      "reconcile",
      "reviewUsage",
      "reset",
      "issues",
      "drain",
      "pending",
      "reviewDelivery",
    ],
  },
  { from, name: "createSqliteMeterLedger", methods: ["transaction"] },
  { from, name: "createPostgresMeterLedger", methods: ["transaction"] },
  {
    from: from + "/reporter",
    name: "createWorkloadMeterReporter",
    methods: ["record", "handlerMetrics"],
  },
  { from: from + "/elysia", name: "workloadMeterElysia" },
  { from: from + "/health", name: "createMeteringHealthChecks" },
];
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
const id = (v) =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= 512 &&
  v.trim() === v &&
  !v.includes("\0") &&
  v.isWellFormed();
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const positive = (v) => count(v) && v > 0;
const amount = (v) =>
  Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER;
function inspectMetering(r, { absent, unknown }) {
  const { get, call: c, errors, pending, warnings, prod } = r;
  const { method, name } = c;
  function check(k, v, test, optional = false) {
    if (v === unknown) pending.add(k);
    else if (!(optional && v === absent) && !test(v)) errors.add("Check " + k);
  }
  const field = (k, test, optional = false) => check(k, get(k), test, optional);
  const ids = (...keys) => keys.forEach((k) => field(k, id));
  const toggle = (x) => typeof x === "boolean";
  const arg = (i, k, test, optional = false) =>
    check(k, c.argumentLiteral(i), test, optional);
  const timer = (k) => {
    r.limit(k);
    r.range(k, 2147483647);
  };
  const reporter = name === "createWorkloadMeterReporter";
  function ledger() {
    const f = c.factory("ledger");
    if (
      f?.from === from &&
      ["createSqliteMeterLedger", "createPostgresMeterLedger"].includes(f.name)
    )
      return;
    r.methods("ledger", "transaction");
  }
  if (method === "transaction") {
    arg(0, "tenant", id);
    check("transaction callback", c.argumentCallback(1), (x) => x === true);
    return;
  }
  if (name === "createPostgresMeterLedger") {
    r.callback("transaction");
    return;
  }
  if (name === "createSqliteMeterLedger") {
    if (get("$self") === unknown && !r.structured("$self"))
      pending.add("dedicated persistent SQLite connection");
    else errors.add("Supply a dedicated persistent SQLite Database");
    return;
  }
  if (name === "createMeteringHealthChecks") {
    for (const k of ["windowMs", "stuckAfterMs", "failAfter"]) timer(k);
    r.limit("graceMs", 0);
    r.callback("now", true);
    r.optionalText("group");
    for (const k of ["warnShare", "warnTrippedShare"])
      field(k, (x) => amount(x) && x <= 1, true);
    return;
  }
  if (name === "workloadMeterElysia") {
    const f = c.factory("reporter");
    if (
      f?.from !== from + "/reporter" ||
      f.name !== "createWorkloadMeterReporter"
    )
      r.methods("reporter", "record");
    r.callback("exclude", true);
    return;
  }
  if (method === "record" || method === "handlerMetrics") {
    ids("eventId");
    field("at", count);
    if (reporter) {
      field("durationMs", amount);
      field("ok", toggle);
      if (method === "record") {
        ids("name");
        field("kind", (x) => ["request", "handler"].includes(x));
        field("statusCode", (x) => count(x) && x >= 100 && x < 600, true);
        field(
          "method",
          (x) =>
            id(x) &&
            [
              "GET",
              "POST",
              "PUT",
              "DELETE",
              "HEAD",
              "PATCH",
              "OPTIONS",
            ].includes(x.toUpperCase()),
          true,
        );
      } else field("mutationName", id, true);
      field("cpuMs", amount, method === "record");
    } else {
      ids("tenant", "source");
      field("type", (x) =>
        ["process", "handler", "observation", "ai"].includes(x),
      );
      const type = get("type");
      if (type === "handler" || type === "ai") {
        field("ok", toggle);
        field("durationMs", amount);
      }
      if (type === "handler" || type === "observation") field("cpuMs", amount);
      if (type === "observation") {
        ids("processId");
        field("rssBytes", count);
        field("baseline", toggle, true);
      }
      if (type === "ai") {
        for (const k of ["inputTokens", "outputTokens"]) field(k, count);
        field("costMicros", count, true);
      }
      if (type === "process")
        field("transition", (x) =>
          [
            "spawn",
            "adopt",
            "ready",
            "restored",
            "lru-evict",
            "idle-kill",
            "exit",
          ].includes(x),
        );
    }
    for (const k of ["bytesIn", "bytesOut", "heapBytes"])
      field(k, reporter ? amount : count, true);
    return;
  }
  if (method) {
    if (["reviewDelivery", "reviewUsage", "reset"].includes(method)) {
      ids("tenant", "actor", "reason");
      if (method === "reset") ids("id");
      else field("sequence", positive);
      if (method === "reviewDelivery") {
        ids("destination", "token");
        field("decision", (v) => ["confirm", "replay"].includes(v));
        field("confirmedSettled", (v) => v === true);
      }
      return;
    }
    arg(0, "tenant", id);
    if (method === "seal" || method === "reconcile") {
      const start = c.argumentLiteral(1, "start"),
        end = c.argumentLiteral(1, "end");
      check("period start", start, count);
      check("period end", end, positive);
      if (count(start) && count(end) && start >= end)
        errors.add("End the period after its start");
    }
    if (method === "rollingSum") {
      arg(1, "rolling dimension", (x) => rolling.includes(x));
      arg(2, "windowMs", positive);
    }
    if (method === "drain") {
      arg(1, "destination", id);
      arg(2, "drain limit", positive, true);
    }
    if (method === "issues" || method === "pending")
      arg(1, "after", count, true);
    return;
  }
  ledger();
  if (reporter) {
    ids("tenant", "sourceId");
    field("durableIdempotency", (v) => v === true);
    field(
      "token",
      (v) =>
        typeof v === "string" &&
        !!v.trim() &&
        v.trim() === v &&
        !/[\r\n]/.test(v),
    );
    if (prod && typeof get("token") === "string")
      warnings.add("Load the collector token from a secret source");
    field("endpoint", (v) => {
      if (typeof v !== "string") return false;
      try {
        const u = new URL(v);
        return (
          !u.username &&
          !u.password &&
          !u.hash &&
          !u.search &&
          (u.protocol === "https:" ||
            (u.protocol === "http:" &&
              ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)))
        );
      } catch {
        return false;
      }
    });
    r.callback("fetch", true);
    r.callback("onError", true);
    timer("timeoutMs");
    timer("flushIntervalMs");
    r.limit("batchSize");
    r.range("batchSize", 10000);
    r.limit("maxPending");
    const n = get("batchSize") === absent ? 100 : get("batchSize"),
      max = get("maxPending") === absent ? 1000 : get("maxPending");
    if (positive(n) && positive(max) && n > max)
      errors.add("Keep batchSize within maxPending");
    return;
  }
  r.callback("clock", true);
  r.callback("onBreach", true);
  r.limit("deliveryTimeoutMs");
  r.range("deliveryTimeoutMs", 1073741823);
  for (const k of ["sinks", "restore", "snapshot"]) {
    if (get(k) === absent) continue;
    if (get(k) === unknown && !r.structured(k)) pending.add(k);
    else errors.add("Migrate legacy " + k);
  }
  function members(k, mode) {
    if (get(k) === absent) return [];
    const list = c.members(k, mode);
    if (!list) field(k, () => false);
    return list ?? [];
  }
  const destinations = new Set();
  for (const item of members("destinations", "list")) {
    const key = item.literal("id");
    check("destination id", key, id);
    if (id(key) && destinations.has(key))
      errors.add("Use distinct destination IDs");
    destinations.add(key);
    check("delivery mode", item.literal("mode"), (x) =>
      ["review", "durable-idempotency"].includes(x),
    );
    check("send", item.callback("send"), (x) => x === true);
  }
  for (const group of members("budgets", "registry")) {
    const entries = group.entries("$self");
    if (!entries) check("budget", group.literal("$self"), () => false);
    for (const entry of entries ?? []) {
      if (!dimensions.includes(entry.name))
        errors.add("Use a cumulative budget dimension");
      check("budget limit", entry.literal("$self"), amount);
    }
  }
  for (const group of members("rollingBudgets", "registry")) {
    const list = group.items("$self"),
      seen = new Set();
    if (!list) check("rolling budgets", group.literal("$self"), () => false);
    for (const item of list ?? []) {
      const k = item.literal("dimension"),
        ms = item.literal("windowMs");
      check("rolling dimension", k, (x) => rolling.includes(x));
      check("windowMs", ms, positive);
      check("rolling limit", item.literal("limit"), (v) => amount(v) && v > 0);
      if (rolling.includes(k) && positive(ms)) {
        const key = k + ":" + ms;
        if (seen.has(key)) errors.add("Remove duplicate rolling windows");
        seen.add(key);
      }
    }
  }
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "metering diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspectMetering);
  },
};
