import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { computeInvoice } from "@absolutejs/billing";
import { createSqliteMeterLedger, createMeter } from "../src";
import { audit, event, fixture } from "./fixture";
test("separate handles serialize and deduplicate across restart, tenant and source", async () => {
  await using f = fixture();
  const m = f.meter;
  const db = new Database(f.path);
  const other = createMeter({ ledger: createSqliteMeterLedger(db) });
  try {
    const results = await Promise.all([m.record(event), other.record(event)]);
    expect(results.map((r) => r.status).sort()).toEqual([
      "accepted",
      "duplicate",
    ]);
    await other.record({ ...event, source: "other" });
    await m.record({ ...event, tenant: "other" });
    await expect(other.record({ ...event, ok: false })).rejects.toThrow(
      "conflict",
    );
    expect((await other.usage("t"))?.requests).toBe(2);
    expect((await other.usage("other"))?.requests).toBe(1);
  } finally {
    await other.dispose();
    db.close();
  }
});
test("invalid events never count and malformed budgets fail at startup", async () => {
  await using f = fixture({ clock: () => 12 });
  const db = new Database(":memory:");
  expect(() => createSqliteMeterLedger(db)).toThrow();
  db.close();
  expect(() =>
    createMeter({ ledger: f.ledger, budgets: { t: { requests: NaN } } }),
  ).toThrow();
  for (const patch of [
    { eventId: "" },
    { source: " " },
    { at: 13 },
    { cpuMs: NaN },
    { bytesOut: -1 },
    { bytesIn: 1.5 },
    { durationMs: Infinity },
    { unknown: 1 },
  ]) {
    await expect(f.meter.record({ ...event, ...patch })).rejects.toThrow();
  }
  expect(await f.meter.usage("t")).toBeNull();
  await f.meter.record({ ...event, bytesOut: Number.MAX_SAFE_INTEGER });
  await expect(
    f.meter.record({ ...event, eventId: "next", bytesOut: 1 }),
  ).rejects.toThrow();
  expect((await f.meter.usage("t"))?.requests).toBe(1);
});
test("reset advances only the cumulative baseline and is replay safe", async () => {
  let now = 10,
    alerts = 0;
  await using f = fixture({
    clock: () => now,
    budgets: { "*": { requests: 1 } },
    rollingBudgets: { t: [{ dimension: "requests", windowMs: 5, limit: 1 }] },
    onBreach() {
      alerts++;
      throw Error("unavailable");
    },
  });
  const m = f.meter;
  await m.record(event);
  await m.record(event);
  expect(alerts).toBe(1);
  expect(await m.reset({ ...audit, id: "reset" })).toBe(1);
  expect(await m.tripped("t")).toBe(true);
  expect(await m.rollingSum("t", "requests", 5)).toBe(1);
  now = 16;
  expect(await m.allow("t")).toBe(true);
  await m.record({ ...event, eventId: "next", at: now });
  now = 25;
  expect(await m.reset({ ...audit, id: "reset" })).toBe(1);
  expect(await m.allow("t")).toBe(false);
  await expect(
    m.reset({ ...audit, id: "reset", actor: "other" }),
  ).rejects.toThrow();
  expect((await m.usage("t"))?.requests).toBe(2);
  expect(alerts).toBe(2);
});
test("counter baselines survive restarts and anomalies never advance them", async () => {
  await using f = fixture();
  const m = f.meter;
  const sample = (
    at: number,
    cpuMs: number,
    baseline = false,
    processId = "p",
  ) =>
    m.record({
      type: "observation",
      source: "s",
      tenant: "t",
      eventId: String(at),
      processId,
      at,
      cpuMs,
      baseline,
      rssBytes: 45,
    });
  expect((await sample(1, 5)).issue).toBe("missing-baseline");
  await sample(3, 10, true);
  expect((await sample(2, 20)).issue).toBe("out-of-order");
  expect((await sample(4, 2)).issue).toBe("regression");
  expect((await sample(5, 50, true)).issue).toBe("repeated-baseline");
  await sample(6, 12);
  await sample(7, 20, true, "new");
  expect(await m.usage("t")).toMatchObject({
    processCpuMs: 2,
    processRssBytesPeak: 45,
    lastObservationAt: 7,
  });
  await expect(m.seal("t", { start: 0, end: 8 })).rejects.toThrow("Review");
  for (const { sequence } of await m.issues("t"))
    await m.reviewUsage({ ...audit, sequence });
  expect((await m.seal("t", { start: 0, end: 8 })).events).toBe(3);
});
test("sealed usage feeds Billing and a late event has one reviewed resolution", async () => {
  await using f = fixture();
  const m = f.meter;
  await m.record(event);
  await m.record({ ...event, eventId: "b", at: 20 });
  const period = { start: 10, end: 20 };
  const receipt = await m.seal("t", period);
  expect(
    computeInvoice({
      ...receipt,
      plan: {
        name: "base",
        pricedDimensions: { requests: { unit: 1, perUnitMicros: 11 } },
      },
    }).totalMicros,
  ).toBe(11);
  await expect(m.seal("t", { start: 11, end: 21 })).rejects.toThrow(
    "Overlapping",
  );
  const late = await m.record({ ...event, eventId: "late" });
  expect(late.issue).toBe("late");
  expect((await m.reconcile("t", period)).unresolved).toBe(1);
  const review = { ...audit, sequence: late.sequence };
  await expect(
    m.reviewUsage({
      ...review,
      adjustment: { at: 15, amounts: { requests: 1 } },
    }),
  ).rejects.toThrow("open");
  await m.reviewUsage({
    ...review,
    adjustment: { at: 21, amounts: { requests: 1 } },
  });
  await expect(m.reviewUsage(review)).rejects.toThrow("reviewed");
  expect(await m.seal("t", period)).toEqual(receipt);
  expect((await m.seal("t", { start: 20, end: 30 })).usage.requests).toBe(2);
  expect(await m.issues("t")).toEqual([]);
  f.db.exec("UPDATE meter_events SET delta='{}' WHERE seq=1");
  await expect(m.reconcile("t", period)).rejects.toThrow("mismatch");
});
test("process, handler and AI rollups reconcile over multiple history pages", async () => {
  await using f = fixture();
  const m = f.meter;
  await m.record({
    type: "process",
    transition: "spawn",
    source: "s",
    eventId: "spawn",
    tenant: "t",
    at: 13,
    hibernationGbSeconds: 0.1,
  });
  await m.record({
    type: "ai",
    source: "s",
    eventId: "ai",
    tenant: "t",
    at: 11,
    inputTokens: 20,
    outputTokens: 13,
    costMicros: 51,
    ok: false,
    durationMs: 3,
  });
  for (let i = 0; i < 260; i++)
    await m.record({
      ...event,
      eventId: String(i),
      heapBytes: i,
      bytesOut: 10,
      bytesIn: 2,
      ok: false,
    });
  expect((await m.seal("t", { start: 1, end: 20 })).usage).toMatchObject({
    errors: 260,
    heapBytesPeak: 259,
    bytesEgress: 2600,
    bytesIngress: 520,
    aiErrors: 1,
    aiCostMicros: 51,
    aiOutputTokens: 13,
    aiInputTokens: 20,
    lastAt: 13,
    spawns: 1,
    hibernationGbSeconds: 0.1,
  });
  expect(await m.rollingSum("t", "requests", Number.MAX_SAFE_INTEGER)).toBe(
    260,
  );
}, 30000);
