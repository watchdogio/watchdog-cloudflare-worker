// Server runtimes only. Never derive the destination or credentials from a request.
function clean(value, limit) {
  if (typeof value !== "string") return "";
  return value
    .slice(0, 16384)
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s/@]+@/gi, "[redacted]@")
    .replace(
      /(?:bearer\s+|(?:password|secret|token|api[_-]?key|authorization|cookie)["']?\s*[:=]).*/gi,
      "[redacted]",
    )
    .replace(/(?:\/(?:home|users)\/|[a-z]:\\users\\)[^/\\\s]+/gi, "~")
    .replace(/[\w.+-]+@[\w.-]+|\b[a-z0-9_-]{32,}\b/gi, "[redacted]")
    .replace(/[?#][^\s)]*/g, "")
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, " ")
    .slice(0, limit)
    .replace(/[\uD800-\uDFFF]/gu, "�");
}

export function createReporter(options) {
  const reported = new WeakSet();
  let pending = 0;
  let preparing = false;
  async function captureException(error, context = {}, automatic = false) {
    if (typeof window !== "undefined" || pending >= 8 || preparing)
      return false;
    let body, key;
    preparing = true;
    try {
      const { siteId, beforeSend } = options;
      key = options.key;
      if (
        !/^wd_[a-z0-9]{1,64}$/.test(siteId) ||
        !/^wdp_[a-f0-9]{64}$/.test(key)
      )
        return false;
      const object = error !== null && typeof error === "object";
      if (automatic && object && reported.has(error)) return false;
      const event = {
        name: clean(error?.name, 64) || "Error",
        message: clean(typeof error === "string" ? error : error?.message, 512),
        stack: clean(error?.stack, 4096),
        time: Date.now(),
      };
      for (const field of ["runtime", "framework", "environment", "release"]) {
        const value = options[field];
        if (value)
          event[field] =
            field === "release" && /^[0-9a-f]{40}$/i.test(value)
              ? value.slice(0, 12)
              : clean(value, 96);
      }
      for (const field of [
        "method",
        "route",
        "routeType",
        "routerKind",
        "renderSource",
        "revalidateReason",
      ]) {
        if (context[field])
          event[field] = clean(context[field], field === "route" ? 320 : 96);
      }
      if (typeof error?.digest === "string")
        event.digest = clean(error.digest, 96);
      if (
        typeof context.replay === "string" &&
        /^[a-f0-9]{32}\.[a-f0-9]{32}\.\d{13}$/.test(context.replay)
      )
        event.replay = context.replay;
      const frame = event.stack.match(
        /(?:^|\n)\s*at (?:.*? \()?([^\s()]+):(\d+):(\d+)\)?/,
      );
      if (frame)
        Object.assign(event, {
          file: clean(frame[1], 320),
          line: Number(frame[2]),
          column: Number(frame[3]),
        });
      if (object) reported.add(error);
      if (beforeSend && beforeSend(event) === false) return false;
      body = JSON.stringify({ ...event, site: siteId });
      if (new TextEncoder().encode(body).length > 32768) return false;
    } catch {
      return false;
    } finally {
      preparing = false;
    }
    pending++;
    try {
      const result = await fetch("https://t.watchdog.io/v1/server-errors", {
        method: "POST",
        body,
        headers: {
          "Content-Type": "application/json",
          "Watchdog-Proxy-Key": key,
        },
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(1500),
      });
      return result.status === 202;
    } catch {
      return false;
    } finally {
      pending--;
    }
  }

  // Wrap the app handler, not the public analytics proxy.
  function wrapHandler(handler, route) {
    return async function (request, ...args) {
      try {
        return await handler.call(this, request, ...args);
      } catch (error) {
        try {
          const headers = request.headers;
          const replay =
            typeof headers?.get === "function"
              ? headers.get("watchdog-replay-context")
              : headers?.["watchdog-replay-context"];
          const report = captureException(
            error,
            { route, method: request.method, replay },
            true,
          );
          const ctx = args[1];
          if (typeof ctx?.waitUntil === "function") ctx.waitUntil(report);
          else await report;
        } catch {}
        throw error;
      }
    };
  }
  function errorMiddleware(error, req, res, next) {
    void captureException(
      error,
      {
        method: req.method,
        route: req.route?.path,
        replay: req.headers?.["watchdog-replay-context"],
      },
      true,
    );
    return next(error);
  }
  return { captureException, wrapHandler, errorMiddleware };
}
