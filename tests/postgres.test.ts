import { test, expect } from "bun:test";
import { Pool } from "pg";
import { createPostgresTransactionRunner } from "@absolutejs/reliability";
import {
  createMeter,
  createPostgresMeterLedger,
  METER_POSTGRES_SCHEMA,
} from "../src";
test.skipIf(!process.env.METER_TEST_POSTGRES)(
  "PostgreSQL serializes concurrent producers, closes periods and fences workers",
  async () => {
    const pool = new Pool({
      connectionString: process.env.METER_TEST_POSTGRES,
      max: 6,
    });
    try {
      await pool.query(METER_POSTGRES_SCHEMA);
      const ledger = createPostgresMeterLedger(
        createPostgresTransactionRunner(pool),
      );
      let calls = 0;
      const meter = createMeter({
        ledger,
        destinations: [
          {
            id: "invoice",
            mode: "review",
            async send() {
              calls++;
            },
          },
        ],
      });
      const tenant = crypto.randomUUID();
      const e = {
        tenant,
        source: "node",
        at: 10,
        type: "handler" as const,
        eventId: "r",
        cpuMs: 1,
        durationMs: 1,
        ok: true,
      };
      const results = await Promise.all(
        Array.from({ length: 30 }, (_, i) =>
          meter.record({ ...e, eventId: String(i % 5) }),
        ),
      );
      expect(results.filter((r) => r.status === "accepted")).toHaveLength(5);
      expect((await meter.usage(tenant))?.requests).toBe(5);
      await Promise.all([
        meter.drain(tenant, "invoice"),
        meter.drain(tenant, "invoice"),
      ]);
      expect(calls).toBe(5);
      const receipts = await Promise.all([
        meter.seal(tenant, { start: 1, end: 20 }),
        meter.seal(tenant, { start: 1, end: 20 }),
      ]);
      expect(receipts[0]).toEqual(receipts[1]);
      expect((await meter.record(e)).issue).toBe("late");
      const decision = {
        tenant,
        sequence: 6,
        actor: "operator",
        reason: "reviewed",
        adjustment: { at: 21, amounts: { requests: 1 } },
      };
      const decisions = await Promise.allSettled([
        meter.reviewUsage(decision),
        meter.reviewUsage(decision),
      ]);
      expect(decisions.filter((d) => d.status === "fulfilled")).toHaveLength(1);
      expect((await meter.usage(tenant))?.requests).toBe(6);
      expect(await meter.reset({ ...decision, id: "renewal" })).toBe(7);
      expect(await meter.seal(tenant, { start: 1, end: 20 })).toEqual(
        receipts[0],
      );
      await expect(
        ledger.transaction(tenant, async (q) => {
          await q("DELETE FROM meter_events WHERE tenant=?", tenant);
          throw Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(
        (await meter.reconcile(tenant, { start: 1, end: 20 })).unresolved,
      ).toBe(0);
      await meter.dispose();
    } finally {
      await pool.end();
    }
  },
);
