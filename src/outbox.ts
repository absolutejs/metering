import type { MeterLedger } from "./ledger";
import { name, number, type MeterEvent, type Usage } from "./events";
import {
  recordMeteringFailure,
  recordMeteringSuccess,
  startMeteringWait,
} from "./healthLog";
export type Destination = {
  id: string;
  mode: "durable-idempotency" | "review";
  send: (message: {
    event: MeterEvent;
    delta: Partial<Usage>;
    idempotencyKey: string;
    signal: AbortSignal;
  }) => Promise<void>;
};
export type DeliveryReview = {
  tenant: string;
  destination: string;
  sequence: number;
  token: string;
  actor: string;
  reason: string;
  decision: "confirm" | "replay";
  confirmedSettled: true;
};
export function delivery(
  ledger: MeterLedger,
  destinations: Destination[],
  clock: () => number,
  timeout: number,
) {
  number(timeout, 1);
  if (timeout > 1073741823) throw Error("Invalid timeout");
  const byId = new Map<string, Destination>();
  for (const d of destinations) {
    name(d.id);
    if (
      byId.has(d.id) ||
      !["durable-idempotency", "review"].includes(d.mode) ||
      typeof d.send !== "function"
    )
      throw Error("Invalid destination");
    byId.set(d.id, d);
  }
  const drain = async (tenant: string, destination: string, limit = 50) => {
    name(tenant);
    name(destination);
    number(limit, 1);
    const d = byId.get(destination);
    if (!d) throw Error("Unknown destination");
    let delivered = 0;
    while (delivered < limit) {
      const claim = await ledger.transaction(tenant, async (q) => {
        const now = clock();
        number(now);
        const [row] = await q(
          "SELECT o.seq,o.state,o.mode,o.until_ms,e.body,e.delta FROM meter_outbox o JOIN meter_events e ON e.tenant=o.tenant AND e.seq=o.seq WHERE o.tenant=? AND o.dest=? AND o.state<>'done' ORDER BY o.seq LIMIT 1",
          tenant,
          d.id,
        );
        if (!row) return;
        if (row.mode !== d.mode) throw Error("Destination guarantee changed");
        if (row.state === "sending" && Number(row.until_ms) > now) return;
        if (row.state !== "pending" && d.mode === "review")
          throw Error("Delivery requires review");
        const token = crypto.randomUUID(),
          seq = Number(row.seq);
        await q(
          "UPDATE meter_outbox SET state='sending',token=?,until_ms=? WHERE tenant=? AND dest=? AND seq=?",
          token,
          now + 2 * timeout,
          tenant,
          d.id,
          seq,
        );
        return {
          token,
          seq,
          event: JSON.parse(String(row.body)) as MeterEvent,
          delta: JSON.parse(String(row.delta)),
        };
      });
      if (!claim) break;
      const { token, seq, event, delta } = claim;
      const finish = startMeteringWait("sinks");
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const idempotencyKey = JSON.stringify([
          event.tenant,
          event.source,
          event.eventId,
          d.id,
        ]);
        await Promise.race([
          Promise.resolve().then(() =>
            d.send({ event, delta, idempotencyKey, signal: controller.signal }),
          ),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(Error("Timeout"));
              controller.abort();
            }, timeout);
          }),
        ]);
        clearTimeout(timer);
        await ledger.transaction(tenant, async (q) => {
          const rows = await q(
            "UPDATE meter_outbox SET state='done' WHERE tenant=? AND dest=? AND seq=? AND token=? AND state='sending' RETURNING seq",
            tenant,
            d.id,
            seq,
            token,
          );
          if (!rows.length) throw Error("Lost claim");
        });
        recordMeteringSuccess("sinks", String(destinations.indexOf(d)));
        delivered++;
      } catch (error) {
        recordMeteringFailure("sinks", String(destinations.indexOf(d)), error);
        try {
          await ledger.transaction(tenant, async (q) => {
            await q(
              "UPDATE meter_outbox SET state=?,until_ms=0 WHERE tenant=? AND dest=? AND seq=? AND token=? AND state='sending'",
              d.mode === "review" ? "review" : "pending",
              tenant,
              d.id,
              seq,
              token,
            );
          });
        } catch {
          /* expiry recovers a lost update */
        }
        throw Error(
          d.mode === "review"
            ? "Delivery uncertain. Review required"
            : "Delivery unconfirmed. Retry with original key",
        );
      } finally {
        clearTimeout(timer);
        finish();
      }
    }
    return delivered;
  };
  const reviewDelivery = async (input: DeliveryReview) => {
    const r = structuredClone(input);
    for (const field of [r.tenant, r.destination, r.actor, r.reason, r.token])
      name(field);
    number(r.sequence, 1);
    if (
      r.confirmedSettled !== true ||
      !["confirm", "replay"].includes(r.decision)
    )
      throw Error("Invalid review");
    await ledger.transaction(r.tenant, async (q) => {
      const now = clock();
      number(now);
      const rows = await q(
        "UPDATE meter_outbox SET state=?,token=NULL,until_ms=0 WHERE tenant=? AND dest=? AND seq=? AND token=? AND mode='review' AND (state='review' OR (state='sending' AND until_ms<=?)) RETURNING seq",
        r.decision === "confirm" ? "done" : "pending",
        r.tenant,
        r.destination,
        r.sequence,
        r.token,
        now,
      );
      if (!rows.length) throw Error("Stale or active delivery");
      await q(
        "INSERT INTO meter_reviews VALUES(?,?,?,?,?,?,?,?)",
        r.tenant,
        r.destination,
        r.sequence,
        r.token,
        r.actor,
        r.reason,
        r.decision,
        now,
      );
    });
  };
  const pending = async (tenant: string, after = 0) => {
    name(tenant);
    number(after);
    return ledger.transaction(tenant, async (q) => {
      const now = clock();
      number(now);
      return (
        await q(
          "SELECT * FROM meter_outbox WHERE tenant=? AND state<>'done' AND seq IN (SELECT DISTINCT seq FROM meter_outbox WHERE tenant=? AND state<>'done' AND seq>? ORDER BY seq LIMIT 200) ORDER BY seq,dest",
          tenant,
          tenant,
          after,
        )
      ).map((r) => ({
        tenant,
        destination: String(r.dest),
        sequence: Number(r.seq),
        token: r.token,
        state:
          r.state === "sending" && Number(r.until_ms) <= now
            ? r.mode === "review"
              ? "review"
              : "pending"
            : r.state,
      }));
    });
  };
  return { drain, reviewDelivery, pending };
}
