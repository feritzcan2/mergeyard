import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";
import { server } from "./fixture.mjs";

test("browser — Needs attention says what stopped, why and what to do", async (t) => {
  const api = await server(t);
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const sql = (text) =>
    execFileSync("sqlite3", [
      "-cmd",
      ".timeout 3000",
      api.options.env.MERGEYARD_HOME + "/mergeyard.db",
      text,
    ]);
  const flow = JSON.stringify({
    entry: "check",
    steps: [{ id: "check", type: "command", name: "Run the checks" }],
  });
  sql(`BEGIN;
    INSERT INTO projects(repo) VALUES('org/shop'),('org/other');
    INSERT INTO project_names(repo,name) VALUES('org/shop','Shop');
    INSERT INTO policies(repo,enabled,version) VALUES('org/shop',1,1),('org/other',1,1);
    INSERT INTO workflows(repo,version,body) VALUES('org/shop',1,'${flow}');
    INSERT INTO runs(id,repo,number,request,sha,title,state,result,updated) VALUES
      (1,'org/shop',2,'a','aa','Add run statistics','Blocked','Stopped',unixepoch()-50400),
      (2,'org/shop',3,'b','bb','Superseded work','Superseded','Old',unixepoch()-60000),
      (3,'org/shop',4,'c','cc','Export invoices','Interrupted','The computer disconnected.',unixepoch()-300),
      (4,'org/other',9,'d','dd','Other work','Blocked','Stopped',unixepoch()-90000),
      (5,'org/shop',6,'e','ee','Round prices','Skipped','No message sent.',unixepoch()-7200);
    INSERT INTO automatic(run,base,version,publish) SELECT id,'base',1,1 FROM runs;
    INSERT INTO bindings(run,workflow,step) VALUES(1,1,'check'),(5,1,'check');
    INSERT INTO problems(repo,code,detail,run) VALUES
      ('org/shop','runner-2','Execution stopped with status 6. If a tool is missing, install it on Mac.'||char(10)||'Installing packages'||char(10)||'curl: (6) Could not resolve host: nodejs.org'||char(10),1),
      ('org/shop','runner-3','Old reason',2),
      ('org/other','runner-9','Other reason',4),
      ('org/shop','unlinked-octo','No message sent. It is not certain who octo is in Slack.',5);
    INSERT INTO slack_names(id,name) VALUES('U2','Ada'),('U3','Alan');
    INSERT INTO searches(account,login,run,state,candidates) VALUES(1,'octo',5,'Unsure','[{"member":"U2","reason":"Same name"},{"member":"U3","reason":"Same team"}]');
    INSERT INTO requests(id,repo,source,team,channel,thread,author,state,revision) VALUES(5,'org/shop','slack','T1','C1','1700000000.1','U1','Blocked',1);
    INSERT INTO request_messages(request,team,event,ts,author,body) VALUES(5,'T1','e','1700000000.1','U1','<@UBOT01> Send the monthly report');
    INSERT INTO problems(repo,code,detail) VALUES
      ('org/shop','slack-request-5','API Error: 401 Sign in again.'),
      ('org/shop','slack-connection','Slack requests are offline.');
    COMMIT;`);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  });
  const [name, value] = cookie.split("=");
  await context.addCookies([
    { url: api.origin, name, value, httpOnly: true, sameSite: "Strict" },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(api.origin + "/#/problems?project=org%2Fshop");
  const row = (text) => page.locator("article", { hasText: text });
  const headings = () => page.locator(".problems h3").allTextContents();
  const badge = page
    .locator("aside nav")
    .getByRole("button", { name: /^Needs attention/ })
    .locator("em");

  // Conditions come first, then the newest. What was overtaken is gone.
  await row("Slack is not connected").waitFor();
  assert.deepEqual(await headings(), [
    "Slack is not connected",
    "PR #4 · Export invoices",
    "No Slack account for octo",
    "PR #2 · Add run statistics",
    "Slack request #5 · Send the monthly report",
  ]);
  assert.equal(await badge.innerText(), "5");
  await page.getByText("1 in other projects").waitFor();
  const stopped = row("Add run statistics");
  await stopped.getByText("Run the checks").waitFor();
  await stopped.getByText("Could not resolve host: nodejs.org").waitFor();
  await stopped.getByText("Shop · Run #1 · 14 hours ago").waitFor();
  assert.deepEqual(await stopped.getByRole("button").allTextContents(), [
    "Retry",
    "Dismiss",
  ]);
  assert.equal(
    await stopped
      .getByRole("link", { name: "PR #2 · Add run statistics" })
      .getAttribute("href"),
    "#/runs/local/1?project=org%2Fshop",
  );
  assert.deepEqual(
    await row("monthly report").getByRole("button").allTextContents(),
    ["Retry agent", "Dismiss"],
  );
  assert.deepEqual(
    await row("Slack is not connected").getByRole("button").allTextContents(),
    ["Slack is not connected", "Open Slack"],
  );
  assert.deepEqual(await row("octo").getByRole("button").allTextContents(), [
    "It is Ada",
    "It is Alan",
    "Open Developers",
    "Dismiss",
    "Don't show again for this step",
  ]);
  await page.screenshot({ path: "target/problems.png" });

  // The whole row opens the run, its commands do not.
  const box = await stopped.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height - 6);
  await page.getByRole("heading", { name: "Run the checks" }).waitFor();
  await page.getByRole("button", { name: "Back to Needs attention" }).click();
  await stopped.getByRole("button", { name: "Dismiss" }).click();
  await stopped.waitFor({ state: "detached" });
  assert.equal(await badge.innerText(), "4");
  await row("Export invoices").getByRole("button", { name: "Retry" }).click();
  // GitHub is not there, so it stops again at once and says why.
  await row("Export invoices")
    .getByText(/Cannot read this pull request/)
    .first()
    .waitFor();

  // Only the notice goes. The same step still reports that it stopped.
  await row("octo").getByRole("button", { name: "Don't show again" }).click();
  await row("octo").waitFor({ state: "detached" });
  await page.getByText("hidden for Run the checks").waitFor();
  await page.screenshot({ path: "target/problems-muted.png" });
  await page.getByRole("button", { name: "Show again" }).click();
  await row("octo").waitFor();

  for (const width of [720, 390]) {
    await page.setViewportSize({ width, height: 700 });
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    );
    await page.screenshot({ path: "target/problems-" + width + ".png" });
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(api.origin + "/#/problems?project=org%2Fother");
  await row("Other work").getByRole("button", { name: "Dismiss" }).click();
  await row("Other work").waitFor({ state: "detached" });
  // A blocked schedule has a request ID, but no Slack conversation.
  sql(`BEGIN;
    INSERT INTO requests(id,repo,source) VALUES(6,'org/other','schedule');
    INSERT INTO request_sources VALUES(6,'org/other','night','schedule','night:1','{"kind":"schedule","triggerId":"night","due":1}');
    INSERT INTO request_work VALUES(6,1,'Blocked');
    INSERT INTO problems(repo,code,detail) VALUES('org/other','trigger-start-6','Could not start night.');
    COMMIT;`);
  const start = row("Could not start night");
  await start.waitFor();
  assert.doesNotMatch(await start.innerText(), /Slack request/);
  assert.match(await start.innerText(), /Schedule · 00:00 UTC/);
  const retry = page.waitForResponse("**/api/v1/starts/6/retry");
  await start.getByRole("button", { name: "Retry" }).click();
  assert.equal((await retry).status(), 204);
  await start.waitFor({ state: "detached" });
  sql(`INSERT INTO runs(id,repo,number,request,state,title,result)
    VALUES(6,'org/other',-6,'night','Skipped','Nightly check','Pull request #77 is still open.');`);
  await page.goto(api.origin + "/#/runs");
  const skipped = page.getByRole("link", { name: /Nightly check/ });
  await skipped.waitFor();
  assert.doesNotMatch(await skipped.innerText(), /Slack|PR review/);
  const filter = page.getByRole("button", { name: "From Slack" });
  await filter.click();
  await skipped.waitFor({ state: "detached" });
  await filter.click();
  await skipped.click();
  await page
    .getByText(/Pull request #77 is still open/)
    .first()
    .waitFor();
  assert.deepEqual(errors, []);
});
