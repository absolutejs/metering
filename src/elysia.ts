import { Elysia } from "elysia";
import type { WorkloadMeterReporter } from "./reporter";

type MeterContext = {
  path?: string;
  request: Request;
  route?: string;
  set?: { status?: number | string };
};

export type WorkloadMeterElysiaOptions = {
  exclude?: (context: MeterContext) => boolean | Promise<boolean>;
  reporter: WorkloadMeterReporter;
};

const statusCode = (value: number | string | undefined) => {
  const parsed =
    typeof value === "number" ? value : Number.parseInt(value ?? "200", 10);

  return Number.isFinite(parsed) ? parsed : 200;
};

const NOT_FOUND = 404;
/* Scanners try endless URLs, and a name per URL would use up the collector's
 * names for every real route. */
const nameOf = (context: MeterContext, status: number) => {
  if (context.route) return context.route;
  if (status === NOT_FOUND) return "unmatched";

  return "unmatched";
};

export const workloadMeterElysia = (options: WorkloadMeterElysiaOptions) => {
  const starts = new WeakMap<Request, number>();

  return new Elysia({ name: "@absolutejs/metering/elysia" })
    .onRequest(async (context) => {
      if (options.exclude && (await options.exclude(context))) return;
      starts.set(context.request, performance.now());
    })
    .onAfterResponse(async (context) => {
      const startedAt = starts.get(context.request);
      if (startedAt === undefined) return;
      starts.delete(context.request);
      const status =
        context.responseValue instanceof Response
          ? context.responseValue.status
          : statusCode(context.set?.status);
      const contentLength = Number(
        context.request.headers.get("content-length") ?? "",
      );
      await options.reporter.record({
        eventId: crypto.randomUUID(),
        at: Date.now(),
        ...(Number.isSafeInteger(contentLength) && contentLength > 0
          ? { bytesIn: contentLength }
          : {}),
        durationMs: performance.now() - startedAt,
        kind: "request",
        method: context.request.method,
        name: nameOf(context, status),
        ok: status < 500,
        statusCode: status,
      });
    })
    .as("global");
};
