import { chromium } from "playwright-core";
import { server } from "./fixture.mjs";
import test from "node:test";
import assert from "node:assert/strict";
test("P10 — eight tabs share a stream, recover after leader loss and restart", async (t) => {
  let api = await server(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  context.setDefaultTimeout(12000);
  const pair = await api.post("/api/v1/pair", { code: api.code });
  const cookie = pair.headers.get("set-cookie").split(";")[0];
  await context.addCookies([
    { name: "mergeyard", value: cookie.split("=")[1], url: api.origin },
  ]);
  const streams = [];
  context.on("request", (r) => {
    if (r.url() === api.origin + "/api/v1/events")
      streams.push(r.frame().page());
  });
  const tabs = await Promise.all(
    Array.from({ length: 8 }, async () => {
      const page = await context.newPage();
      await page.goto(api.origin);
      await page
        .getByRole("heading", { name: "Set up your first project" })
        .waitFor();
      return page;
    }),
  );
  async function add(repo) {
    assert.equal(
      (await api.post("/api/v1/projects", { repo }, cookie)).status,
      204,
    );
    await Promise.all(
      tabs.map(async (p) => {
        await p.getByRole("button", { name: /^Switch project/ }).click();
        const option = p.getByRole("menuitemradio", {
          name: repo,
          exact: true,
        });
        await option.waitFor();
        assert.equal(await option.count(), 1);
        await p.keyboard.press("Escape");
      }),
    );
  }
  await add("org/first");
  assert.equal(streams.length, 1);
  const leader = streams[0];
  tabs.splice(tabs.indexOf(leader), 1);
  await leader.close();
  await add("org/next");
  assert.equal(streams.length, 2);
  api = await api.restart();
  await add("org/restarted");
  const res = await fetch(api.origin + "/api/v1/events", {
    headers: { cookie, "last-event-id": "0" },
    signal: AbortSignal.timeout(3000),
  });
  const reader = res.body.getReader();
  const data = new TextDecoder().decode((await reader.read()).value);
  assert.match(data, /data: snapshot/);
  assert.match(data, /id: [1-9]/);
  await reader.cancel();
});
