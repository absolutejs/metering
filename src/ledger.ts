import type { Database } from "bun:sqlite";
import type { TransactionRunner, SqlClient } from "@absolutejs/reliability";

export type LedgerRow = Record<string, string | number | null>;
export type Query = (
  sql: string,
  ...values: (string | number | null)[]
) => Promise<LedgerRow[]>;
/** One serializable tenant operation. Never retry the callback implicitly. */
export type MeterLedger = {
  transaction<T>(tenant: string, run: (query: Query) => Promise<T>): Promise<T>;
};
const schema = [
  "CREATE TABLE IF NOT EXISTS meter_reports(tenant TEXT NOT NULL,source TEXT NOT NULL,eid TEXT NOT NULL,cursor_id BIGINT NOT NULL,endpoint TEXT NOT NULL,metric TEXT NOT NULL,original TEXT NOT NULL,body TEXT NOT NULL,sent INTEGER NOT NULL,PRIMARY KEY(tenant,source,eid),UNIQUE(tenant,source,cursor_id))",
  "CREATE INDEX IF NOT EXISTS meter_backlog ON meter_reports(tenant,source,sent,cursor_id)",
  "CREATE INDEX IF NOT EXISTS meter_names ON meter_reports(tenant,source,metric)",
  "CREATE TABLE IF NOT EXISTS meter_resets(tenant TEXT NOT NULL,id TEXT NOT NULL,actor TEXT NOT NULL,reason TEXT NOT NULL,seq BIGINT NOT NULL,stamp BIGINT NOT NULL,baseline TEXT NOT NULL,PRIMARY KEY(tenant,id))",
  "CREATE TABLE IF NOT EXISTS meter_decisions(tenant TEXT NOT NULL,seq BIGINT NOT NULL,actor TEXT NOT NULL,reason TEXT NOT NULL,stamp BIGINT NOT NULL,adjustment BIGINT,PRIMARY KEY(tenant,seq),UNIQUE(tenant,adjustment))",
  "CREATE TABLE IF NOT EXISTS meter_totals(tenant TEXT PRIMARY KEY, totals TEXT, revision BIGINT NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS meter_events(tenant TEXT NOT NULL,source TEXT NOT NULL,eid TEXT NOT NULL,seq BIGINT NOT NULL,stamp BIGINT NOT NULL,body TEXT NOT NULL,delta TEXT,issue TEXT,PRIMARY KEY(tenant,source,eid),UNIQUE(tenant,seq))",
  "CREATE INDEX IF NOT EXISTS meter_by_time ON meter_events(tenant,stamp)",
  "CREATE TABLE IF NOT EXISTS meter_counters(tenant TEXT NOT NULL,source TEXT NOT NULL,process TEXT NOT NULL,stamp BIGINT NOT NULL,cpu DOUBLE PRECISION NOT NULL,PRIMARY KEY(tenant,source,process))",
  "CREATE TABLE IF NOT EXISTS meter_periods(tenant TEXT NOT NULL,lo BIGINT NOT NULL,hi BIGINT NOT NULL,receipt TEXT NOT NULL,PRIMARY KEY(tenant,lo))",
  "CREATE TABLE IF NOT EXISTS meter_outbox(tenant TEXT NOT NULL,dest TEXT NOT NULL,seq BIGINT NOT NULL,mode TEXT NOT NULL,state TEXT NOT NULL,token TEXT,until_ms BIGINT NOT NULL DEFAULT 0,PRIMARY KEY(tenant,dest,seq))",
  "CREATE INDEX IF NOT EXISTS meter_due ON meter_outbox(tenant,dest,state,seq)",
  "CREATE TABLE IF NOT EXISTS meter_reviews(tenant TEXT NOT NULL,dest TEXT NOT NULL,seq BIGINT NOT NULL,token TEXT NOT NULL,actor TEXT NOT NULL,reason TEXT NOT NULL,decision TEXT NOT NULL,stamp BIGINT NOT NULL,PRIMARY KEY(tenant,dest,seq,token))",
];
export const METER_POSTGRES_SCHEMA = schema.join(";\n") + ";";
export function createSqliteMeterLedger(db: Database): MeterLedger {
  if (
    typeof db?.exec !== "function" ||
    db.inTransaction ||
    !db.filename ||
    db.filename === ":memory:"
  )
    throw Error("Use a dedicated persistent SQLite file");
  db.exec("PRAGMA busy_timeout=5000;" + METER_POSTGRES_SCHEMA);
  return {
    transaction(tenant, run) {
      // Serialize the async transaction boundary, including separate handles on the same JS thread.
      const promise = sqliteTail.then(async () => {
        if (db.inTransaction) throw Error("Unexpected transaction");
        db.exec("BEGIN IMMEDIATE");
        try {
          const query: Query = async (sql, ...args) =>
            db.query(sql).all(...args) as LedgerRow[];
          await query(
            "INSERT INTO meter_totals(tenant) VALUES(?) ON CONFLICT DO NOTHING",
            tenant,
          );
          const result = await run(query);
          db.exec("COMMIT");
          return result;
        } catch (error) {
          if (db.inTransaction) db.exec("ROLLBACK");
          throw error;
        }
      });
      sqliteTail = promise.then(
        () => {},
        () => {},
      );
      return promise;
    },
  };
}
let sqliteTail = Promise.resolve();
export function createPostgresMeterLedger(
  runner: TransactionRunner,
): MeterLedger {
  if (typeof runner?.transaction !== "function")
    throw Error("Supply a transaction runner");
  return {
    transaction: (tenant, run) =>
      runner.transaction(async (client: SqlClient) => {
        const query: Query = async (sql, ...args) => {
          let i = 0;
          return (
            await client.query(
              sql.replace(/\?/g, () => "$" + ++i),
              args,
            )
          ).rows as LedgerRow[];
        };
        await query(
          "INSERT INTO meter_totals(tenant) VALUES(?) ON CONFLICT DO NOTHING",
          tenant,
        );
        await query(
          "SELECT tenant FROM meter_totals WHERE tenant=? FOR UPDATE",
          tenant,
        );
        return run(query);
      }),
  };
}
