import Elysia from "elysia";
import type { Logger } from "pino";
import type { ElysiaPinoOptions } from "./types";

/**
 * The plugin type after `.as("global")` — isolates the "global" overload's
 * return (which preserves `derive: { log }`) so both scope branches can share
 * one stable type and consumers get a typed `ctx.log`.
 */
type WithGlobalLog<T> = T extends { as(scope: "global"): infer R } ? R : never;

/**
 * Elysia plugin that attaches a pino logger to the request context as `ctx.log`.
 *
 * A focused drop-in for `@bogeychan/elysia-logger`'s `.into()`, keeping only the
 * parts this codebase uses: a request-scoped child logger and (optionally) a
 * single structured line per response.
 * Targets **Elysia 2.0**; the 1.4-compatible build stays on the `latest` dist-tag
 * at 0.1.x.
 *
 * @param logger The base logger (typically from {@link createPinoLogger}).
 * @param options See {@link ElysiaPinoOptions}.
 *
 * @example
 * const log = createPinoLogger({ runEnv: process.env.RUN_ENV, service: "ext-thx-elysia" });
 * const app = new Elysia().use(elysiaPino(log, { autoLog: true }));
 * app.get("/", ({ log }) => { log.info("hello"); return "ok"; });
 */
export function elysiaPino(logger: Logger, options: ElysiaPinoOptions = {}) {
  const {
    requestScoped = true,
    requestIdHeader = "x-request-id",
    autoLog = false,
    autoLogLevel = "info",
    as = "global",
    name = "@extend-therapy/elysia-pino",
    seed,
  } = options;

  // Per-request start times for the auto-log latency field. Keyed by the Request
  // so it stays off the context type and self-cleans once the request is GC'd.
  const started = new WeakMap<Request, number>();

  // Both hooks are registered unconditionally (behaviour gated by `autoLog`
  // inside them) so `app` has one concrete type — no union from conditional
  // construction, which would otherwise strip `ctx.log` from consumers. They're
  // registered locally then propagated with a trailing `.as(scope)`, the pattern
  // the other plugins in this org use.
  const forRequest = (request: Request): Logger => {
    if (!requestScoped) return logger;
    const requestId = request.headers.get(requestIdHeader) ?? crypto.randomUUID();
    return logger.child({
      requestId,
      method: request.method,
      path: new URL(request.url).pathname,
    });
  };

  // Two-stage, the same shape as elysia-external-session's session resolve.
  // Elysia 2.0 runs `derive` post-validation, so a log attached only there is
  // missing from a consumer's pre-validation `transform` (an auth guard), and a
  // guard that logs throws a TypeError, a 500 where it meant to answer 401.
  // `transform` builds the logger and writes it onto the context. It adds
  // nothing to the context *type*, so the derive republishes the same instance
  // for a typed `ctx.log`: one child, and one generated requestId, per request.
  // The derive's fallback only covers a request whose transform never ran.
  // `decorate` is what types `ctx.log` inside a consumer's transform: Elysia
  // types that stage from decorators and store only. The base logger it holds
  // is replaced per request by the transform below.
  const app = new Elysia({ name, seed: seed ?? options })
    .decorate("log", logger)
    .onTransform((ctx) => {
      if (autoLog) started.set(ctx.request, performance.now());
      ctx.log = forRequest(ctx.request);
    })
    .derive((ctx) => {
      if (autoLog && !started.has(ctx.request)) started.set(ctx.request, performance.now());
      return { log: ctx.log === logger ? forRequest(ctx.request) : ctx.log };
    })
    .onAfterResponse((ctx) => {
      if (!autoLog) return;
      const start = started.get(ctx.request);
      started.delete(ctx.request);
      const log = (ctx as { log?: Logger }).log ?? logger;

      log[autoLogLevel](
        {
          method: ctx.request.method,
          path: new URL(ctx.request.url).pathname,
          status: ctx.set.status,
          ...(start !== undefined
            ? { latencyMs: Math.round((performance.now() - start) * 100) / 100 }
            : {}),
        },
        "request completed",
      );
    });

  // `.as()` is overloaded per literal; branch on the literal and normalise the
  // rarely-used "plugin" path to the same stable type so `ctx.log` stays typed.
  if (as === "plugin") return app.as("plugin") as unknown as WithGlobalLog<typeof app>;
  return app.as("global");
}
