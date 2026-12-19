import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { Elysia } from "elysia";
import { workloadMeterElysia } from "../src/elysia";
import {
  clearMeteringHealthLog,
  createMeteringHealthChecks,
  type MeteringHealthCheckName,
  type MeteringHealthOptions,
} from "../src/health";
import {
  meteringFailureKind,
  recordMeteringProblem,
  recordMeteringSuccess,
} from "../src/healthLog";
import { createDurableSink, createMeter, type AIMeterEvent } from "../src";
import {
  createWorkloadMeterReporter,
  type WorkloadMeterReporterOptions,
  type WorkloadMeterWireEvent,
} from "../src/reporter";

const MINUTE = 60_000;
const run = async (
  name: MeteringHealthCheckName,
  options: MeteringHealthOptions = {},
) => {
  const check = createMeteringHealthChecks({ graceMs: 0, ...options }).find(
    (candidate) => candidate.name === name,
  );
  if (!check) throw new Error(`no ${name}`);

  return check.check();
};
const status = async (
  name: MeteringHealthCheckName,
  options?: MeteringHealthOptions,
) => (await run(name, options)).status;
const ai = (extra: Partial<AIMeterEvent> = {}): AIMeterEvent => ({
  durationMs: 1,
  inputTokens: 10,
  ok: true,
  outputTokens: 1,
  tenant: "acme",
  type: "ai",
  ...extra,
});
const request = {
  durationMs: 1,
  kind: "request",
  name: "/",
  ok: true,
} as const;

/** A collector with the hosted one's rules: whole numbers, known methods, at
 *  most 256 names, and no gap between event numbers. */
const collector = (refuse?: (event: WorkloadMeterWireEvent) => boolean) => {
  const state = {
    answer: 200,
    cursor: 0,
    events: [] as WorkloadMeterWireEvent[],
    names: new Set<string>(),
    requests: 0,
  };
  const respond: WorkloadMeterReporterOptions["fetch"] = async (_, init) => {
    state.requests += 1;
    if (state.answer !== 200)
      return new Response(null, { status: state.answer });
    const { events } = JSON.parse(String(init?.body)) as {
      events: WorkloadMeterWireEvent[];
    };
    const invalid = events.some(
      (event) =>
        ![event.cpu_ms, event.duration_ms, event.bytes_in ?? 0].every(
          (value) => Number.isInteger(value) && value >= 0,
        ) ||
        !/^[A-Za-z0-9_./:*-]{1,128}$/u.test(event.name) ||
        refuse?.(event),
    );
    if (invalid) return new Response(null, { status: 422 });
    for (const event of events.filter(({ cursor }) => cursor > state.cursor)) {
      if (event.cursor !== state.cursor + 1)
        return new Response("gap", { status: 500 });
      state.cursor = event.cursor;
      state.names.add(event.name);
      if (state.names.size > 256) return new Response(null, { status: 500 });
      state.events.push(event);
    }

    return new Response(null, { status: 202 });
  };

  return { respond, state };
};
const reporterTo = (
  fetch: WorkloadMeterReporterOptions["fetch"],
  extra: Partial<WorkloadMeterReporterOptions> = {},
) =>
  createWorkloadMeterReporter({
    endpoint: "http://host/meter-events",
    fetch,
    flushIntervalMs: 60_000,
    sourceId: "s",
    token: "t",
    ...extra,
  });

let quiet: { mockRestore: () => void };
beforeAll(() => {
  quiet = spyOn(console, "error").mockImplementation(() => undefined);
});
afterAll(() => quiet.mockRestore());
beforeEach(clearMeteringHealthLog);

describe("metering health checks", () => {
  test("pass when nothing has happened", async () => {
    for (const check of createMeteringHealthChecks({ graceMs: 0 }))
      expect((await check.check()).status).toBe("pass");
  });

  test("describe themselves, for the team unless told otherwise", () => {
    const checks = createMeteringHealthChecks({
      describe: { metering_storage: { audience: "public", title: "Usage" } },
      exclude: ["metering_sinks"],
      group: "Billing",
    });
    const described = new Map(checks.map((c) => [c.name, c.describe]));
    expect(described.has("metering_sinks")).toBe(false);
    expect(described.get("metering_storage")).toMatchObject({
      audience: "public",
      group: "Billing",
      source: "@absolutejs/metering",
      title: "Usage",
    });
    expect(described.get("metering_delivery")?.audience).toBe("team");
    expect(described.get("metering_delivery")).not.toHaveProperty("group");
  });

  test("pass during the grace period, and forget old failures", async () => {
    for (let index = 0; index < 3; index += 1)
      recordMeteringProblem("storage", "writes", "down");
    const result = await run("metering_storage", { graceMs: MINUTE });
    expect(result.status).toBe("pass");
    expect(result.observed).toMatchObject({ wouldBe: "fail" });
    expect(
      await status("metering_storage", { now: () => Date.now() + 6 * MINUTE }),
    ).toBe("pass");
  });

  test("judge shares by every outcome, not the spaced events", async () => {
    for (let index = 0; index < 400; index += 1)
      recordMeteringSuccess("storage", "writes");
    recordMeteringProblem("storage", "writes", "down");
    expect(await status("metering_storage")).toBe("pass");
  });

  test("know what a failure means", () => {
    expect(meteringFailureKind({ status: 401 })).toBe("credentials");
    expect(meteringFailureKind({ code: "28P01" })).toBe("credentials");
    expect(meteringFailureKind({ status: 429 })).toBe("busy");
    expect(meteringFailureKind({ code: "57014" })).toBe("timeout");
    expect(meteringFailureKind({ status: 503 })).toBe("down");
    expect(meteringFailureKind({ status: 422 })).toBe("rejected");
    expect(meteringFailureKind(new Error("x"))).toBe("error");
  });
});

describe("durable sink", () => {
  test("fails when usage can't be saved, and counts what is lost", async () => {
    const sink = createDurableSink({
      write: () => {
        throw Object.assign(new Error("x"), { code: "ECONNREFUSED" });
      },
    });
    for (let index = 0; index < 3; index += 1) {
      for (let event = 0; event < 10; event += 1) sink.ingest(ai());
      await sink.flush();
    }
    expect((await run("metering_storage")).message).toContain(
      "can't be reached",
    );
    expect(await run("metering_lost_usage")).toMatchObject({
      observed: { kept: 0, lost: 30 },
      status: "fail",
    });
  });

  test("closing waits for a write that is already running", async () => {
    let stored = 0;
    const sink = createDurableSink({
      batchSize: 1,
      write: async (events) => {
        await Bun.sleep(10);
        stored += events.length;
      },
    });
    sink.ingest(ai());
    expect(sink.pending()).toBe(0);
    await sink.close();
    expect(stored).toBe(1);
  });

  test("a lost event can be ingested again, and a broken onError is contained", async () => {
    const stored: unknown[] = [];
    let broken = true;
    const sink = createDurableSink({
      onError: () => {
        throw new Error("hook");
      },
      write: (events) => {
        if (broken) throw new Error("down");
        stored.push(...events);
      },
    });
    sink.ingest(ai({ requestId: "a" }));
    await sink.flush();
    broken = false;
    sink.ingest(ai({ requestId: "a" }));
    sink.ingest(ai({ requestId: "a" }));
    await sink.flush();
    expect(stored).toHaveLength(1);
  });
});

describe("reporter", () => {
  test("sends what the hosted collector accepts", async () => {
    const { respond, state } = collector();
    const reporter = reporterTo(respond);
    reporter.record({
      ...request,
      cpuMs: 0.4,
      durationMs: 6.22,
      errorName: "1 Bad Error!",
      name: "/caf\u00e9 menu",
    });
    reporter.record({ ...request, durationMs: 9_000_000 });
    reporter.record({ ...request, method: "PROPFIND" });
    await reporter.flush();
    expect(state.events).toMatchObject([
      {
        cpu_ms: 0,
        duration_ms: 6,
        error_name: "Bad_Error_",
        name: "/caf__menu",
      },
      { duration_ms: 3_600_000 },
    ]);
    expect(state.events).toHaveLength(2);
    await reporter.dispose();
  });

  test("a scan of unknown URLs doesn't use up the collector's names", async () => {
    const { respond, state } = collector();
    const reporter = reporterTo(respond);
    const app = new Elysia()
      .use(workloadMeterElysia({ reporter }))
      .get("/real/:id", () => "x");
    for (let index = 0; index < 300; index += 1)
      await app.handle(new Request(`http://l/scan-${index}`));
    await app.handle(new Request("http://l/real/1"));
    for (let index = 0; index < 300; index += 1)
      reporter.record({ ...request, name: `/own-${index}` });
    await Bun.sleep(5);
    await reporter.flush();
    expect(state.events).toHaveLength(601);
    expect(state.names.has("unmatched")).toBe(true);
    expect(state.names.has("/real/:id")).toBe(true);
    expect(state.names.size).toBeLessThanOrEqual(256);
    await reporter.dispose();
  });

  test("leaves out the one event the collector refuses, without a gap", async () => {
    const { respond, state } = collector(({ name }) => name === "/bad");
    const reporter = reporterTo(respond);
    for (let index = 0; index < 60; index += 1)
      reporter.record({ ...request, name: index === 37 ? "/bad" : "/ok" });
    await reporter.flush();
    expect(state.events).toHaveLength(59);
    expect(state.cursor).toBe(59);
    expect(await status("metering_delivery")).not.toBe("fail");
    expect((await run("metering_lost_usage")).observed).toMatchObject({
      kept: 59,
      lost: 1,
    });
    await reporter.dispose();
  });

  test("a collector that refuses everything keeps the events and isn't flooded", async () => {
    const { respond, state } = collector();
    state.answer = 422;
    const reporter = reporterTo(respond);
    for (let index = 0; index < 90; index += 1) reporter.record(request);
    await expect(reporter.flush()).rejects.toThrow("422");
    expect(state.requests).toBeLessThan(40);
    expect(await status("metering_delivery")).toBe("fail");
    state.answer = 200;
    await reporter.flush();
    expect(state.events).toHaveLength(87);
    await reporter.dispose();
  });

  test("never throws when the queue is full, and says so once", async () => {
    const { respond, state } = collector();
    state.answer = 503;
    const errors: string[] = [];
    const reporter = reporterTo(respond, {
      batchSize: 5,
      maxPending: 10,
      onError: (error) => {
        errors.push(String(error));
        throw new Error("hook");
      },
    });
    for (let index = 0; index < 30; index += 1) reporter.record(request);
    await Bun.sleep(1);
    expect(errors.filter((error) => error.includes("limit"))).toHaveLength(1);
    expect(await run("metering_backlog")).toMatchObject({
      observed: { limit: 10, pending: 10 },
      status: "fail",
    });
    expect((await run("metering_lost_usage")).observed).toMatchObject({
      lost: 20,
    });
    state.answer = 200;
    await reporter.dispose();
    expect(state.events).toHaveLength(10);
    expect(await status("metering_backlog")).toBe("pass");
  });

  test("tries again by itself, even when nothing new is recorded", async () => {
    const { respond, state } = collector();
    state.answer = 503;
    const reporter = reporterTo(respond, { flushIntervalMs: 5 });
    reporter.record(request);
    await Bun.sleep(50);
    expect(state.requests).toBe(1);
    state.answer = 200;
    await Bun.sleep(1_100);
    expect(state.events).toHaveLength(1);
    await reporter.dispose();
  });

  test("gives up on a collector that never answers", async () => {
    const reporter = reporterTo(
      (_, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          );
        }),
      { timeoutMs: 10 },
    );
    reporter.record(request);
    for (let index = 0; index < 3; index += 1)
      await reporter.flush().catch(() => undefined);
    expect((await run("metering_delivery")).message).toContain(
      "doesn't answer in time",
    );
  });

  test("a refused token fails at once", async () => {
    const { respond, state } = collector();
    state.answer = 401;
    const reporter = reporterTo(respond);
    reporter.record(request);
    await reporter.flush().catch(() => undefined);
    expect(await run("metering_delivery")).toMatchObject({
      message: "Sending usage failed: the key or password is refused",
      status: "fail",
    });
  });
});

describe("meter", () => {
  test("a value that isn't a number can't switch a budget off", async () => {
    const meter = createMeter({ budgets: { "*": { aiInputTokens: 20 } } });
    meter.record(ai({ inputTokens: Number.NaN }));
    meter.record(ai());
    expect(meter.usage("acme")?.aiInputTokens).toBe(10);
    expect(meter.allow("acme")).toBe(true);
    meter.record(ai());
    expect(meter.allow("acme")).toBe(false);
    expect(await status("metering_values")).toBe("warn");
  });

  test("an unreadable CPU counter keeps the baseline", () => {
    const meter = createMeter();
    for (const cpuMs of [100, Number.NaN, 150])
      meter.record({ cpuMs, rssBytes: 1, tenant: "t", type: "observation" });
    expect(meter.usage("t")?.processCpuMs).toBe(150);
  });

  test("one broken sink fails the check, however well the others do", async () => {
    const meter = createMeter({
      sinks: [() => undefined, () => Promise.reject(new Error("x"))],
    });
    for (let index = 0; index < 3; index += 1) meter.record(ai());
    await Bun.sleep(0);
    expect(await status("metering_sinks")).toBe("fail");
  });

  test("dispose waits for sinks that are still writing", async () => {
    let written = 0;
    const meter = createMeter({
      sinks: [
        async () => {
          await Bun.sleep(5);
          written += 1;
        },
      ],
    });
    meter.record(ai());
    await meter.dispose();
    expect(written).toBe(1);
  });

  test("warns when acting on a budget breaks", async () => {
    const meter = createMeter({
      budgets: { "*": { aiRequests: 1 } },
      onBreach: async () => {
        throw new Error("x");
      },
    });
    meter.record(ai());
    await Bun.sleep(0);
    expect(await status("metering_budget_alerts")).toBe("warn");
  });

  test("warns when most tenants are over budget, not when one is", async () => {
    const meter = createMeter({ budgets: { "*": { aiRequests: 2 } } });
    for (let index = 0; index < 20; index += 1)
      meter.record(ai({ tenant: `t${index}` }));
    meter.record(ai({ tenant: "t0" }));
    expect(await status("metering_budgets")).toBe("pass");
    for (let index = 1; index < 10; index += 1)
      meter.record(ai({ tenant: `t${index}` }));
    expect(await status("metering_budgets")).toBe("warn");
    await meter.dispose();
    expect(await status("metering_budgets")).toBe("pass");
  });
});
