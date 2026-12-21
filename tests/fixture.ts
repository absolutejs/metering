import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSqliteMeterLedger,
  createMeter,
  type MeterOptions,
} from "../src";
export function fixture(options: Partial<MeterOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "usage-"));
  const path = join(dir, "events.db");
  const db = new Database(path);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL");
  const ledger = createSqliteMeterLedger(db);
  const meter = createMeter({ ledger, ...options });
  return {
    db,
    path,
    ledger,
    meter,
    async [Symbol.asyncDispose]() {
      await meter.dispose();
      db.close();
      rmSync(dir, { recursive: true });
    },
  };
}
export const event = {
  type: "handler" as const,
  tenant: "t",
  at: 10,
  eventId: "e",
  source: "s",
  durationMs: 1,
  ok: true,
  cpuMs: 1,
};
export const audit = { tenant: "t", actor: "operator", reason: "verified" };
