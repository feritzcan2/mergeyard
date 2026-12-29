import test from "node:test";
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { assistantServer } from "./assistant-fixture.mjs";

// Only this fixture's fresh database and local server are used.
test("interval lane, recipient and grouped schedule history on wide and narrow screens", async (t) => {
  const screenshots = process.env.MERGEYARD_SCREENSHOTS;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  const api = await assistantServer(t);
  const repo = "org/intervals";
  await api.call("projects", { repo });
  const trigger = {
    on: "schedule",
    id: "hello",
    entry: "tell",
    every: 10,
    zone: "Europe/Berlin",
    days: ["mon", "fri"],
  };
  const graph = {
    entry: "",
    triggers: [trigger],
    steps: [
      {
        id: "tell",
        name: "Say hello",
        type: "notify",
        instructions: "Hello!",
        recipient: {
          integration: "slack",
          team: "T1",
          id: "U1",
          name: "Ada Lovelace",
        },
      },
    ],
  };
  api.sql(`BEGIN;
    INSERT INTO workflows(repo,version,body) VALUES('${repo}',1,'${JSON.stringify(graph)}');
    INSERT INTO trigger_watch(repo,id,config,due) VALUES('${repo}','hello','${JSON.stringify(trigger)}',unixepoch()+600);
    INSERT INTO runs(repo,number,request,state,title) VALUES('${repo}',42,'pull','Done','A pull request still visible');
    WITH RECURSIVE seq(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM seq WHERE id<300)
    INSERT INTO requests(id,repo,source,author) SELECT id,'${repo}','schedule','' FROM seq;
    INSERT INTO request_sources(request,repo,trigger_id,kind,occurrence,snapshot)
      SELECT id,repo,'hello','schedule',id,json_object('kind','schedule','triggerId','hello','due',unixepoch()+id,'every',10,'days',json('["mon","fri"]'),'zone','Europe/Berlin','time','12:00 CET') FROM requests;
    INSERT INTO runs(repo,number,request,state,title,result) SELECT repo,-id,'schedule-'||id,CASE WHEN id=1 THEN 'Awaiting approval' ELSE 'Done' END,'Scheduled work','Hello delivered' FROM requests;
    INSERT INTO bindings(run,workflow,step,answer) SELECT id,1,'tell',CASE WHEN state='Done' THEN 1 ELSE NULL END FROM runs WHERE number<0;
    INSERT INTO automatic(run,base,version,publish) SELECT id,'main',1,1 FROM runs WHERE number<0;
    COMMIT;`);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const [name, value] = api.cookie.split("=");
  await context.addCookies([{ url: api.origin, name, value }]);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  for (const [size, width] of [
    ["wide", 1440],
    ["narrow", 390],
  ]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(api.origin + "/#/projects/org%2Fintervals/workflow");
    await page.getByText("To Ada Lovelace", { exact: true }).waitFor();
    const lane = page
      .locator(".line-event")
      .filter({ hasText: "Every 10 minutes" });
    assert.equal(await lane.count(), 1);
    assert.match(await lane.innerText(), /Mon.*Fri/);
    assert.match(await page.locator("body").innerText(), /next on/i);
    if (screenshots)
      await page.screenshot({
        path: join(screenshots, `part5-map-${size}.png`),
        fullPage: true,
      });
    await page.goto(api.origin + "/#/runs");
    const row = page.locator(".runRow").filter({ hasText: "Every 10 minutes" });
    await row.waitFor();
    assert.equal(await row.count(), 1);
    assert.match(await row.innerText(), /Latest start: Done/);
    assert.match(await row.innerText(), /org\/intervals/);
    assert.equal((await row.innerText()).match(/Every 10 minutes/g)?.length, 1);
    await page
      .getByText("A pull request still visible", { exact: true })
      .waitFor();
    await page
      .getByRole("button", { name: /Show steps: Every 10 minutes/ })
      .click();
    assert.equal(await page.locator(".runStep").count(), 21);
    if (screenshots)
      await page.screenshot({
        path: join(screenshots, `part5-runs-${size}.png`),
        fullPage: true,
      });
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
  }
  assert.deepEqual(errors, []);
});
