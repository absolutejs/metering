import { defineManifest, toolFactory } from "@absolutejs/manifest";
import { Type } from "typebox";
import type { Meter, MeterOptions } from "./index";

const tool = toolFactory<Meter>();

const budgetSchema = Type.Object(
  {
    aiCostMicros: Type.Optional(
      Type.Number({ minimum: 0, title: "AI cost limit (micros)" }),
    ),
    aiInputTokens: Type.Optional(
      Type.Number({ minimum: 0, title: "AI input-token limit" }),
    ),
    aiOutputTokens: Type.Optional(
      Type.Number({ minimum: 0, title: "AI output-token limit" }),
    ),
    aiRequests: Type.Optional(
      Type.Number({ minimum: 0, title: "AI request limit" }),
    ),
    bytesEgress: Type.Optional(
      Type.Number({
        description:
          "Total bytes the tenant may send back to callers before the breaker trips.",
        minimum: 0,
        title: "Bytes-egress limit",
      }),
    ),
    cpuMs: Type.Optional(
      Type.Number({
        description:
          "Total sandbox CPU milliseconds the tenant may consume before the breaker trips.",
        minimum: 0,
        title: "Sandbox CPU limit (ms)",
      }),
    ),
    errors: Type.Optional(
      Type.Number({
        description:
          "Total failed calls the tenant may accumulate before the breaker trips.",
        minimum: 0,
        title: "Error limit",
      }),
    ),
    hibernationGbSeconds: Type.Optional(
      Type.Number({
        description:
          "Total hibernation footprint (GB-seconds) the tenant may accumulate before the breaker trips.",
        minimum: 0,
        title: "Hibernation limit (GB-seconds)",
      }),
    ),
    processCpuMs: Type.Optional(
      Type.Number({
        description:
          "Total host-process CPU milliseconds (from periodic observations) the tenant may consume before the breaker trips.",
        minimum: 0,
        title: "Process CPU limit (ms)",
      }),
    ),
    requests: Type.Optional(
      Type.Number({
        description:
          "Total calls the tenant may make before the breaker trips.",
        minimum: 0,
        title: "Request limit",
      }),
    ),
  },
  { title: "Budget" },
);

const rollingBudgetSchema = Type.Object(
  {
    dimension: Type.Union(
      [
        Type.Literal("requests"),
        Type.Literal("errors"),
        Type.Literal("cpuMs"),
        Type.Literal("bytesEgress"),
        Type.Literal("aiRequests"),
        Type.Literal("aiInputTokens"),
        Type.Literal("aiOutputTokens"),
        Type.Literal("aiCostMicros"),
      ],
      {
        description: "Which metered quantity this window limits.",
        title: "Dimension",
      },
    ),
    limit: Type.Number({
      description:
        "The breaker trips when the rolling sum in the window reaches this value.",
      exclusiveMinimum: 0,
      title: "Limit",
    }),
    windowMs: Type.Integer({
      description:
        "Length of the sliding window in milliseconds (e.g. 60000 = last minute).",
      minimum: 1,
      title: "Window (ms)",
    }),
  },
  { title: "Rolling budget" },
);

export const manifest = defineManifest<MeterOptions, Meter>()({
  contract: 2,
  identity: {
    accent: "#8b5cf6",
    category: "infrastructure",
    description:
      "Durable per-tenant usage, reviewed adjustments, sealed billing periods and cumulative and rolling budgets.",
    docsUrl: "https://github.com/absolutejs/metering",
    name: "@absolutejs/metering",
    tagline: "Track each customer's usage and stop runaway spend.",
  },
  settings: Type.Object({
    budgets: Type.Optional(
      Type.Record(Type.String(), budgetSchema, {
        description:
          'Cumulative limits per tenant, keyed by tenant id — use "*" as the default for every tenant. Once a limit is hit, the tenant\'s breaker trips and stays tripped until reset.',
        title: "Tenant budgets",
      }),
    ),
    rollingBudgets: Type.Optional(
      Type.Record(Type.String(), Type.Array(rollingBudgetSchema), {
        description:
          'Sliding-window limits per tenant, keyed by tenant id ("*" = default). The breaker re-closes on its own as old events fall out of the window.',
        title: "Rolling-window budgets",
      }),
    ),
  }),
  tools: {
    budget_status: tool.runtime({
      annotations: { readOnlyHint: true },
      authorization: {
        approval: "never",
        audience: "admin",
        effects: ["read"],
        requiredScopes: ["metering:read"],
        resource: { idField: "tenant", type: "tenant-meter" },
      },
      description:
        "One tenant's budget position: configured cumulative and rolling budgets, current usage, and whether the circuit breaker is tripped.",
      handler: async ({ tenant }, meter) =>
        JSON.stringify({
          budget: meter.budget(tenant),
          rollingBudgets: meter.rollingFor(tenant),
          tripped: await meter.tripped(tenant),
          usage: await meter.usage(tenant),
        }),
      input: Type.Object({
        tenant: Type.String({ minLength: 1 }),
      }),
    }),
    usage_issues: tool.runtime({
      annotations: { readOnlyHint: true },
      authorization: {
        approval: "never",
        audience: "admin",
        effects: ["read"],
        requiredScopes: ["metering:read"],
        resource: { idField: "tenant", type: "tenant-meter" },
      },
      description:
        "List up to 200 unresolved usage issues after a tenant sequence.",
      handler: async ({ tenant, after }, meter) =>
        JSON.stringify(
          (await meter.issues(tenant, after)).map(({ sequence, issue }) => ({
            sequence,
            issue,
          })),
        ),
      input: Type.Object({
        tenant: Type.String({ minLength: 1 }),
        after: Type.Optional(Type.Integer({ minimum: 0 })),
      }),
    }),
    reset_breaker: tool.runtime({
      annotations: { idempotentHint: true },
      authorization: {
        approval: "always",
        audience: "admin",
        effects: ["write"],
        idempotency: { mode: "resource" },
        requiredScopes: ["metering:reset"],
        resource: { idField: "tenant", type: "tenant-meter" },
        reversible: false,
      },
      description:
        "Start a cumulative budget period. Preserve rolling limits and history. The host must authenticate the actor and approve the reset ID.",
      handler: async (input, meter) =>
        JSON.stringify({ sequence: await meter.reset(input) }),
      input: Type.Object({
        actor: Type.String({ minLength: 1 }),
        reason: Type.String({ minLength: 1 }),
        id: Type.String({ minLength: 1 }),
        tenant: Type.String({ minLength: 1 }),
      }),
    }),
    tenant_usage: tool.runtime({
      annotations: { readOnlyHint: true },
      authorization: {
        approval: "never",
        audience: "admin",
        effects: ["read"],
        requiredScopes: ["metering:read"],
        resource: { idField: "tenant", type: "tenant-meter" },
      },
      description:
        "One tenant's usage roll-up: requests, errors, infrastructure usage, AI tokens/cost, peak heap/RSS, and spawn count.",
      handler: async ({ tenant }, meter) => {
        const usage = await meter.usage(tenant);

        return usage === null
          ? `no usage recorded for tenant "${tenant}"`
          : JSON.stringify(usage);
      },
      input: Type.Object({
        tenant: Type.String({ minLength: 1 }),
      }),
    }),
  },
  wiring: [
    {
      description:
        "Feed it handler/process/observation/ai events with await meter.record(...) and gate tenant traffic with await meter.allow(tenant). Wire an onBreach callback in code for breach alerts.",
      id: "default",
      server: {
        code: "const meter = createMeter({ ...${settings}, ledger: createSqliteMeterLedger(new Database('usage.sqlite')) });",
        imports: [
          {
            from: "@absolutejs/metering",
            names: ["createMeter", "createSqliteMeterLedger"],
          },
          { from: "bun:sqlite", names: ["Database"] },
        ],
        placement: "module-scope",
      },
      title: "Create the meter",
    },
  ],
});
