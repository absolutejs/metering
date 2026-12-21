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

import { event, fixture } from "./fixture";
test("failed writes, destination failures and alert failures stay visible", async () => {
  await using f = fixture({
    budgets: { t: { requests: 1 } },
    onBreach() {
      throw Error("private");
    },
    destinations: [
      {
        id: "d",
        mode: "review",
        async send() {
          throw Error("private");
        },
      },
    ],
  });
  await expect(f.meter.record({ ...event, cpuMs: NaN })).rejects.toThrow();
  expect(await status("metering_values")).toBe("warn");
  await f.meter.record(event);
  await expect(f.meter.drain("t", "d")).rejects.toThrow();
  for (const key of ["metering_sinks", "metering_budget_alerts"] as const) {
    const result = await run(key);
    expect(result.status).not.toBe("pass");
    expect(JSON.stringify(result)).not.toContain("private");
  }
});
