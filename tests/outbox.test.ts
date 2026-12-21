import { test, expect } from "bun:test";
import { fixture, event, audit } from "./fixture";
test("outbox and usage commit together", async () => {
  await using f = fixture({
    destinations: [{ id: "d", mode: "review", async send() {} }],
  });
  f.db.exec(
    "CREATE TRIGGER fail BEFORE INSERT ON meter_outbox BEGIN SELECT RAISE(ABORT,'blocked'); END",
  );
  await expect(f.meter.record(event)).rejects.toThrow("blocked");
  expect(await f.meter.usage("t")).toBeNull();
  f.db.exec("DROP TRIGGER fail");
  expect((await f.meter.record(event)).sequence).toBe(1);
  expect(await f.meter.pending("t")).toHaveLength(1);
});
test("retry uncertain idempotent sends with exactly the same key", async () => {
  const keys: string[] = [];
  await using f = fixture({
    destinations: [
      {
        id: "d",
        mode: "durable-idempotency",
        async send({ idempotencyKey }) {
          keys.push(idempotencyKey);
          if (keys.length === 1) throw Error("secret");
        },
      },
    ],
  });
  await f.meter.record(event);
  await expect(f.meter.drain("t", "d")).rejects.toThrow("Retry");
  await Promise.all([f.meter.drain("t", "d"), f.meter.drain("t", "d")]);
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  expect(await f.meter.pending("t")).toEqual([]);
});
test("timeout aborts and review fences stale claims", async () => {
  let sends = 0,
    aborted = false;
  await using f = fixture({
    deliveryTimeoutMs: 10,
    destinations: [
      {
        id: "d",
        mode: "review",
        async send({ signal }) {
          sends++;
          signal.onabort = () => {
            aborted = true;
          };
          await new Promise(() => {});
        },
      },
    ],
  });
  const m = f.meter;
  await m.record(event);
  await expect(m.drain("t", "d")).rejects.toThrow("uncertain");
  expect(aborted).toBe(true);
  await expect(m.drain("t", "d")).rejects.toThrow("review");
  expect(sends).toBe(1);
  const r = {
    ...audit,
    destination: "d",
    sequence: 1,
    token: String((await m.pending("t"))[0]?.token),
    decision: "replay" as const,
    confirmedSettled: true as const,
  };
  await m.reviewDelivery(r);
  await expect(m.drain("t", "d")).rejects.toThrow("uncertain");
  await expect(m.reviewDelivery(r)).rejects.toThrow("Stale");
  await m.reviewDelivery({
    ...r,
    token: String((await m.pending("t"))[0]?.token),
    decision: "confirm",
  });
  expect(await m.pending("t")).toEqual([]);
  expect(sends).toBe(2);
});
test("expired manual claims never auto-send and disposal awaits active sends", async () => {
  let now = 10;
  const started = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  await using f = fixture({
    clock: () => now,
    deliveryTimeoutMs: 1000,
    destinations: [
      {
        id: "d",
        mode: "review",
        async send() {
          started.resolve();
          await finish.promise;
        },
      },
    ],
  });
  const m = f.meter;
  await m.record(event);
  const sending = m.drain("t", "d");
  await started.promise;
  expect(await m.drain("t", "d")).toBe(0);
  now = 2011;
  await expect(m.drain("t", "d")).rejects.toThrow("review");
  let closed = false;
  const end = m.dispose().then(() => (closed = true));
  await Bun.sleep(1);
  expect(closed).toBe(false);
  finish.resolve();
  await sending;
  await end;
  await expect(m.record(event)).rejects.toThrow("closed");
});
