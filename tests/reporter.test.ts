import { test, expect } from "bun:test";
import { Elysia } from "elysia";
import { workloadMeterElysia } from "../src/elysia";
import {
  createWorkloadMeterReporter as reporter,
  type WorkloadMeterReporterOptions,
} from "../src/reporter";
import { fixture } from "./fixture";
const base = {
  endpoint: "https://host.invalid/events",
  sourceId: "s",
  tenant: "t",
  token: "secret",
  durableIdempotency: true as const,
  flushIntervalMs: 60000,
};
const input = {
  kind: "request" as const,
  name: "/a",
  eventId: "first",
  durationMs: 1,
  at: 10,
  ok: true,
};
const ack = (cursor: number, source_id = "s") =>
  Response.json({ source_id, acknowledgedRequestCursor: cursor });
test("reject wrong, oversized and missing acknowledgements and resume identical cursor on restart", async () => {
  await using f = fixture();
  const bodies: string[] = [];
  const replies = [
    ack(1, "other"),
    ack(0),
    ack(2),
    new Response("x".repeat(4097)),
    new Response(null, { status: 204 }),
    new Response(null, { status: 422 }),
  ];
  const options: WorkloadMeterReporterOptions = {
    ...base,
    ledger: f.ledger,
    fetch: async (_, init) => {
      expect(init?.redirect).toBe("error");
      bodies.push(String(init?.body));
      return replies.shift() ?? ack(1);
    },
  };
  const a = reporter(options);
  expect(await a.record(input)).toBe(1);
  for (let i = 0; i < 5; i++)
    await expect(a.flush()).rejects.toThrow("acknowledgement");
  await expect(a.dispose()).rejects.toThrow();
  const b = reporter(options);
  await b.flush();
  expect(new Set(bodies).size).toBe(1);
  expect(bodies.length).toBe(7);
  expect(await b.record(input)).toBe(1);
  await expect(b.record({ ...input, name: "changed" })).rejects.toThrow(
    "conflict",
  );
  expect(
    await b.handlerMetrics({
      eventId: "next",
      at: 11,
      ok: true,
      durationMs: 1,
      cpuMs: 0,
    }),
  ).toBe(2);
  replies.push(ack(2));
  await b.dispose();
  await expect(b.record(input)).rejects.toThrow("closed");
});
test("reject unsafe settings, bad data and capacity overflow without gaps", async () => {
  await using f = fixture();
  const options = { ...base, ledger: f.ledger };
  expect(() =>
    reporter({ ...options, endpoint: "http://remote/events" }),
  ).toThrow();
  let available = false;
  const r = reporter({
    ...options,
    batchSize: 1,
    maxPending: 1,
    fetch: async (_, init) =>
      available
        ? ack(JSON.parse(String(init?.body)).events[0].cursor)
        : new Response(null, { status: 401 }),
  });
  await expect(r.record({ ...input, statusCode: 900 })).rejects.toThrow();
  await expect(r.record({ ...input, method: "bad" })).rejects.toThrow();
  expect(await r.record(input)).toBe(1);
  await expect(r.flush()).rejects.toThrow();
  await expect(r.record({ ...input, eventId: "2" })).rejects.toThrow("full");
  available = true;
  await r.flush();
  expect(await r.record({ ...input, eventId: "2" })).toBe(2);
  await r.dispose();
});
test("timeout does not advance the durable source", async () => {
  await using f = fixture();
  let ok = false;
  const r = reporter({
    ...base,
    ledger: f.ledger,
    timeoutMs: 15,
    fetch: async () => (ok ? ack(1) : new Promise<Response>(() => {})),
  });
  await r.record(input);
  await expect(r.flush()).rejects.toThrow();
  expect(f.db.query("SELECT sent FROM meter_reports").get()).toEqual({
    sent: 0,
  });
  ok = true;
  await r.dispose();
});
test("Elysia records a physical request once, excludes configured routes and omits query strings", async () => {
  await using f = fixture();
  let body = "";
  const r = reporter({
    ...base,
    ledger: f.ledger,
    fetch: async (_, init) => {
      body = String(init?.body);
      return ack(1);
    },
  });
  const app = new Elysia()
    .use(
      workloadMeterElysia({ reporter: r, exclude: (c) => c.path === "/skip" }),
    )
    .get("/a", () => "ok")
    .get("/skip", () => "skip");
  await app.handle(new Request("http://localhost/a?secret=1"));
  await app.handle(new Request("http://localhost/skip"));
  await Bun.sleep(10);
  await r.dispose();
  expect(body).not.toContain("secret");
  expect(JSON.parse(body).events).toHaveLength(1);
});
test("a restarted reporter resumes without waiting for new data", async () => {
  await using f = fixture();
  const a = reporter({
    ...base,
    ledger: f.ledger,
    fetch: async () => new Response(null, { status: 500 }),
  });
  await a.record(input);
  await expect(a.dispose()).rejects.toThrow();
  const sent = Promise.withResolvers<number>();
  const b = reporter({
    ...base,
    ledger: f.ledger,
    flushIntervalMs: 10,
    fetch: async (_, init) => {
      sent.resolve(JSON.parse(String(init?.body)).events[0].cursor);
      return ack(1);
    },
  });
  expect(await sent.promise).toBe(1);
  await b.dispose();
});
test("Elysia records the returned Response status and route template", async () => {
  const events: unknown[] = [];
  const app = new Elysia()
    .use(
      workloadMeterElysia({
        reporter: {
          record: async (event) => events.push(event),
          handlerMetrics: async () => 1,
          flush: async () => {},
          dispose: async () => {},
        },
      }),
    )
    .get("/resource/:id", () => new Response("unavailable", { status: 503 }));
  const response = await app.handle(
    new Request("http://localhost/resource/private?key=secret"),
  );
  await Bun.sleep(10);
  expect(response.status).toBe(503);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    statusCode: 503,
    ok: false,
    name: "/resource/:id",
  });
  expect(JSON.stringify(events)).not.toContain("private");
});
