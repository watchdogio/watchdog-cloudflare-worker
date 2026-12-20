import { test } from "node:test";
import assert from "node:assert/strict";
import { createReporter } from "./server-errors.mjs";

test("Node and Worker handlers preserve errors, avoid duplicates and skip status-only failures", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, ...JSON.parse(options.body) });
    return new Response(null, { status: 202 });
  });
  const reporter = createReporter({
    siteId: "wd_test",
    key: "wdp_" + "b".repeat(64),
  });
  const failure = new Error("secret=discard");
  const handler = reporter.wrapHandler(async () => {
    throw failure;
  }, "/items/:id");
  const req = {
    method: "GET",
    headers: { cookie: "discard" },
    url: "/items/discard",
  };
  await assert.rejects(handler(req), (e) => e === failure);
  reporter.errorMiddleware(failure, req, {}, (e) => assert.equal(e, failure));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].route, "/items/:id");
  assert.ok(!JSON.stringify(calls).includes("discard"));
  const worker = new Error("worker");
  let task;
  await assert.rejects(
    reporter.wrapHandler(() => {
      throw worker;
    })(
      new Request("https://example.org"),
      {},
      {
        waitUntil(p) {
          task = p;
        },
      },
    ),
    (e) => e === worker,
  );
  assert.equal(await task, true);
  const response = await reporter.wrapHandler(
    () => new Response(null, { status: 500 }),
  )(req);
  assert.equal(response.status, 500);
  assert.equal(calls.length, 2);
  assert.equal(await reporter.captureException("job"), true);
  assert.equal(calls.length, 3);
  assert.equal(
    await createReporter({ siteId: "wd_test" }).captureException(worker),
    false,
  );
});
