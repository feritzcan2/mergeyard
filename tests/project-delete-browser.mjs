import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";
import { server } from "./fixture.mjs";

test("browser — a project is deleted in its settings, and other windows leave it", async (t) => {
  const api = await server(t);
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const sql = (text) =>
    execFileSync("sqlite3", [
      api.options.env.MERGEYARD_HOME + "/mergeyard.db",
      ".timeout 2000",
      text,
    ])
      .toString()
      .trim();
  sql(`BEGIN;
    INSERT INTO projects VALUES('org/ledger'),('org/payments');
    INSERT INTO project_names VALUES('org/payments','Payments');
    INSERT INTO runs(id,repo,number,request,state,result) VALUES
      (1,'org/ledger',7,'a','Blocked','Stopped'),
      (2,'org/payments',8,'b','Blocked','Stopped');
    COMMIT;`);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const [name, value] = cookie.split("=");
  await context.addCookies([
    { url: api.origin, name, value, httpOnly: true, sameSite: "Strict" },
  ]);
  const errors = [];
  const open = async (hash) => {
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(api.origin + "/" + hash);
    return page;
  };
  const button = (page, name) =>
    page.getByRole("button", { name, exact: true });
  const title = (page, name) =>
    page.getByRole("heading", { name, exact: true }).waitFor();
  const payments = "#/settings?project=org%2Fpayments";

  const page = await open(payments);
  const others = await Promise.all([
    open(payments),
    open("#/runs/local/2?project=org%2Fpayments"),
    open("#/projects/org%2Fpayments/workflow"),
  ]);
  const agents = await open("#/runs?project=org%2Fpayments");
  await title(agents, "Payments / Runs");
  await button(agents, "Agents").click();
  await title(page, "Payments / Settings");

  // Nothing happens before a second look.
  const general = page.getByRole("tab", { name: "General" });
  // GitHub does not answer here, so its tab is marked.
  await general.getByLabel("Needs attention").waitFor();
  await general.click();
  await button(page, "Delete project…").click();
  const review = page.getByRole("group", { name: "Confirm deletion" });
  await review.getByText("Delete Payments (org/payments)?").waitFor();
  assert(
    await button(page, "Cancel").evaluate((e) => e === document.activeElement),
  );
  await review.scrollIntoViewIfNeeded();
  await page.screenshot({ path: "target/project-delete.png" });
  await button(page, "Cancel").click();
  await button(page, "Delete project…").click();

  // A refusal stands where it was asked.
  await page.route("**/projects/delete", (route) =>
    route.fulfill({ status: 409, json: { error: "Not now." } }),
  );
  await button(page, "Delete project").click();
  await review.getByRole("alert").getByText("Not now.").waitFor();
  await page.unroute("**/projects/delete");
  assert.equal(sql("SELECT count(*) FROM projects"), "2");

  await button(page, "Delete project").click();
  for (const window of [page, ...others]) {
    // With one project left there is nothing to choose.
    await title(window, "ledger / Runs");
    await window.screenshot({ path: "target/project-deleted.png" });
    await window.getByText("org/ledger #7", { exact: true }).first().waitFor();
    assert.equal(await window.getByText("org/payments #8").count(), 0);
    assert.equal(await window.getByRole("alert").count(), 0);
  }
  // A page of the server stays and only loses its choice.
  await title(agents, "Agents");
  await button(agents, "Switch project: org/ledger").waitFor();
  await page.screenshot({ path: "target/project-deleted.png" });

  // Without a project, the setup begins again.
  await page.goto(api.origin + "/#/settings?project=org%2Fledger");
  await page.getByRole("tab", { name: "General" }).click();
  await button(page, "Delete project…").click();
  await button(page, "Delete project").click();
  await page.getByLabel("Project name").waitFor();
  await page.screenshot({ path: "target/project-deleted-last.png" });
  assert.equal(sql("SELECT count(*) FROM projects"), "0");
  assert.deepEqual(errors, []);
});
