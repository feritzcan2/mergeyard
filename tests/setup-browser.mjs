// Optional browser exercise for the project setup wizard.
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { setupServer } from "./setup-fixture.mjs";

async function open(t, env) {
  const api = await setupServer(t, env);
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 860 },
  });
  page.setDefaultTimeout(8000);
  const issues = [];
  page.on("pageerror", (error) => issues.push(error.message));
  t.after(() => assert.deepEqual(issues, []));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const heading = (name) => page.getByRole("heading", { name, exact: true });
  await page.goto(api.origin);
  await page.getByLabel("Pairing code").fill(api.code);
  await button("Connect").click();
  await heading("Set up your first project").waitFor();
  const fits = async () =>
    assert(
      await page
        .locator(".setup")
        .evaluate((el) => el.scrollWidth <= el.clientWidth),
    );
  return { api, page, button, heading, fits };
}

test("Setup — the first visit starts in the wizard and ends with an active VM", async (t) => {
  const { api, page, button, heading, fits } = await open(t);
  const next = button("Continue");
  await next.click();
  await page.getByText("Enter a project name.").waitFor();
  await page.getByLabel("Project name").fill("Payments");
  await next.click();
  await page.getByText(/^Choose a repository, or/).waitFor();
  await page.screenshot({ path: "target/setup-first.png" });

  // GitHub can be connected in place. Its repositories then appear.
  await button("Connect · GitHub").click();
  await page.getByLabel("Read-only token").fill("github-token");
  await button("Save and check").click();
  const search = page.getByLabel("Git repository");
  await page.getByRole("radio", { name: /acme\/payments/ }).waitFor();
  await search.fill("PAY");
  assert.equal(await page.getByRole("radio").count(), 1);
  await page.getByRole("radio", { name: /acme\/payments/ }).check();
  assert.equal(await search.inputValue(), "acme/payments");
  assert.equal(await page.getByLabel("Project name").inputValue(), "Payments");
  assert.equal(await page.locator(".setup > [role=alert]").count(), 0);
  await page.screenshot({ path: "target/setup-project.png" });
  await next.click();

  // Without an agent account there is no way on.
  await heading("Connect an agent account").waitFor();
  await page.getByText("Connect one account to continue.").waitFor();
  assert(await next.isDisabled());
  await page.screenshot({ path: "target/setup-account.png" });
  await page.evaluate(() =>
    fetch("/api/v1/connections", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "MERGEYARD_ANTHROPIC_KEY", value: "k" }),
    }),
  );
  await page.getByText("An agent account is connected.").waitFor();
  await next.click();

  await heading("Activate the virtual machine").waitFor();
  assert.equal(api.sql("SELECT count(*) FROM projects"), "0");
  await page.screenshot({ path: "target/setup-vm.png" });
  await button("Create project and activate VM").click();
  await page.getByText("Setting up the VM…").waitFor();
  assert(await button("Open project").isDisabled());
  assert.match(page.url(), /#\/setup\?project=acme%2Fpayments$/);
  await page.reload();
  await page.getByText("Setting up the VM…").waitFor();
  await page.screenshot({ path: "target/setup-progress.png" });

  // A failed start can be repeated.
  api.failVm();
  await page.getByText("The VM is not active").waitFor();
  await page.setViewportSize({ width: 390, height: 820 });
  await fits();
  await page.screenshot({ path: "target/setup-failed-390.png" });
  await button("Try again").click();
  await page
    .locator(".setupState")
    .filter({ hasText: "The VM is not active" })
    .waitFor();
  for (let i = 0; i < 100; i++) {
    if (
      api.sql("SELECT count(*) FROM runs WHERE state='Blocked'") === "2" &&
      api.sql("SELECT state FROM runners") !== "Busy"
    )
      break;
    await page.waitForTimeout(100);
  }
  assert.equal(api.sql("SELECT count(*) FROM runs WHERE state='Blocked'"), "2");
  // Only the end of a successful setup is simulated.
  api.sql(
    "BEGIN; UPDATE runners SET state='Stopped'; UPDATE runs SET state='Done',result='Ready' WHERE id=(SELECT max(id) FROM runs); COMMIT;",
  );
  await heading("Payments is ready").waitFor();
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.screenshot({ path: "target/setup-ready.png" });
  await button("Open project").click();
  await heading("Payments").waitFor();
  await page.getByText("acme/payments", { exact: true }).first().waitFor();
  await page.screenshot({ path: "target/setup-opened.png" });
});

test("Setup — later projects use the same wizard, and it can be left", async (t) => {
  const { api, page, button, heading, fits } = await open(t, {
    MERGEYARD_GITHUB_TOKEN: "github-token",
    MERGEYARD_ANTHROPIC_KEY: "k",
  });
  api.sql("INSERT INTO projects(repo) VALUES('acme/payments')");
  await page.evaluate(() =>
    fetch("/api/v1/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "acme/lib-1" }),
    }),
  );
  await button("Projects").click();
  await button("Add project").click();
  await heading("Add a project").waitFor();
  assert.match(page.url(), /#\/setup$/);
  const used = page.getByRole("radio", { name: /acme\/payments/ });
  await used.waitFor();
  assert(await used.isDisabled());
  await page.getByLabel("Project name").fill("Again");
  await page
    .getByLabel("Git repository")
    .fill("https://github.com/Acme/Payments");
  await button("Continue").click();
  await page.getByText("Acme/Payments already has a project.").waitFor();
  await page.setViewportSize({ width: 390, height: 820 });
  await fits();
  await page.screenshot({ path: "target/setup-add-390.png" });
  await button("Cancel").click();
  await heading("acme/lib-1").waitFor();
  assert.equal(api.sql("SELECT count(*) FROM projects"), "2");
});

test("Setup — a VM waiting for another project's VM explains why, then starts", async (t) => {
  const { api, page, button, fits } = await open(t, {
    MERGEYARD_ANTHROPIC_KEY: "k",
  });
  const add = (repo, name) =>
    page.evaluate(
      async (body) => {
        const response = await fetch("/api/v1/projects/setup", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!response.ok) throw Error(await response.text());
      },
      { repo, name, key: crypto.randomUUID(), approve: true },
    );
  const capacity = await page.evaluate(
    async () =>
      (await (await fetch("/api/v1/snapshot")).json()).server.capacity,
  );
  // Fill every place on this host. The stub keeps these VMs starting.
  for (let i = 0; i < capacity; i++) await add("acme/busy-" + i, "Busy " + i);
  for (let i = 0; i < 100; i++) {
    if (
      api.sql("SELECT count(*) FROM runners WHERE state='Busy'") ===
      String(capacity)
    )
      break;
    await page.waitForTimeout(100);
  }
  await add("acme/next", "Next");
  await page.goto(api.origin + "/#/setup?project=acme%2Fnext");
  await page.reload();
  const state = page.locator(".setupState");
  await state.getByText("Waiting for another project’s VM to stop").waitFor();
  await state.getByText(/In use now: Busy 0\b.*\.$/).waitFor();
  await state
    .getByText(/that VM stops and this one starts by itself/)
    .waitFor();
  assert(await button("Open project").isDisabled());
  await page.screenshot({ path: "target/setup-shared.png" });

  // Leaving the wizard keeps two ways back to it.
  await button("Runs").click();
  await state.waitFor({ state: "detached" });
  await page.screenshot({ path: "target/setup-left.png" });
  await button("Set up Next").click();
  await state.waitFor();
  assert.match(page.url(), /#\/setup\?project=acme%2Fnext$/);
  await button("Projects").click();
  await button("Continue setup").waitFor();
  await page.screenshot({ path: "target/setup-continue.png" });
  await button("Continue setup").click();
  await state.waitFor();
  await page.setViewportSize({ width: 390, height: 820 });
  await fits();
  // Once the others end, this one gets its turn without any action. The stub
  // then fails it too.
  api.failVm();
  await page.getByText("The VM is not active").waitFor();
});
