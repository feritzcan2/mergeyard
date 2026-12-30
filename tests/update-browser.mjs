// The sidebar shows an update that waits, and the page loads again after it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { server } from "./fixture.mjs";

test("The sidebar shows an update, and the page renews itself unless someone writes", async (t) => {
  const api = await server(t);
  const signedIn = await api.post("/api/v1/pair", { code: api.code });
  const cookie = signedIn.headers.get("set-cookie").split(";")[0];
  const made = await api.post(
    "/api/v1/projects",
    { repo: "acme/shop" },
    cookie,
  );
  assert.ok(made.ok, await made.text());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1200, height: 800 },
  });
  const [name, value] = cookie.split("=");
  await page.context().addCookies([{ url: api.origin, name, value }]);
  let state = { build: "one", update: null };
  await page.route(/\/api\/v1\/(snapshot|updates)/, async (route) => {
    const reply = await route.fetch();
    const data = await reply.json();
    const now = data.snapshot ?? data;
    if (now.server) Object.assign(now.server, state);
    await route.fulfill({ response: reply, json: data });
  });
  let loads = 0;
  page.on("load", () => loads++);
  // Any change makes the page ask again.
  const change = async (next) => {
    state = next;
    await api.post("/api/v1/computers/invite", {}, cookie);
  };
  await page.goto(api.origin);
  await page.getByText("Sign out").waitFor();
  assert.equal(await page.getByText("Update available").count(), 0);

  // Its jobs cannot come back to it.
  const warning = page.getByRole("alert").filter({ hasText: "own address" });
  await change({
    build: "one",
    update: null,
    unreachable: "It does not answer in time.",
  });
  await warning.getByText("It does not answer in time.").waitFor();
  if (process.env.SHOT_REACH)
    await page.screenshot({ path: process.env.SHOT_REACH });
  await change({ build: "one", update: null, unreachable: null });
  await warning.waitFor({ state: "detached" });

  // Automatic updates are off: a person installs it with a command.
  const command = "curl -fsSL https://example.com/install.sh | bash";
  await change({
    build: "one",
    update: { build: "two", state: "off", command },
  });
  await page.getByText("Update available").waitFor();
  assert.equal(await page.getByLabel("Update command").inputValue(), command);
  assert.equal(
    await page.getByRole("button", { name: "Install now" }).count(),
    0,
  );
  if (process.env.SHOT_OFF)
    await page.screenshot({ path: process.env.SHOT_OFF });

  await change({ build: "one", update: { build: "two", state: "waiting" } });
  await page.getByLabel("Update command").waitFor({ state: "detached" });
  await page.getByText("Update available").waitFor();
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });

  // The server of the test knows no update, so this one answers for it.
  const asks = [];
  await page.route("**/api/v1/update", (route) => {
    asks.push(route.request().postDataJSON());
    return route.fulfill({ status: 204 });
  });
  const install = page.getByRole("button", { name: "Install now" });
  await install.click();
  await change({ build: "one", update: { build: "two", state: "asked" } });
  await page.getByText("Update starts soon").waitFor();
  assert.equal(await install.count(), 0);
  assert.deepEqual(asks, [{ build: "two" }]);
  const unknown = await api.post("/api/v1/update", { build: "two" }, cookie);
  assert.equal(unknown.status, 409);

  await page.evaluate(() => {
    const field = document.body.appendChild(document.createElement("input"));
    field.focus();
  });
  await change({ build: "two", update: null });
  const reload = page.getByRole("button", { name: "Reload the page" });
  await reload.waitFor();
  assert.equal(loads, 1);
  await reload.click();
  await page.getByText("Sign out").waitFor();
  assert.equal(await reload.count(), 0);

  const again = page.waitForEvent("load");
  await change({ build: "three", update: null });
  await again;
  await page.getByText("Sign out").waitFor();
  assert.equal(await reload.count(), 0);
  // The server of the test stops first.
  await page.unrouteAll({ behavior: "wait" });
  await browser.close();
});
