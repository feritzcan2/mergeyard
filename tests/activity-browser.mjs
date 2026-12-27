import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";
import { server } from "./fixture.mjs";

// A coding agent's run without a VM: its recorded work and changes in Chrome.
test("browser — follow a coding agent and open what it published", async (t) => {
  const api = await server(t);
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const sql = (text) =>
    execFileSync("sqlite3", [
      api.options.env.MERGEYARD_HOME + "/mergeyard.db",
      ".timeout 2000",
      text,
    ]);
  sql(`BEGIN;
    INSERT INTO projects VALUES('org/repo',0);
    INSERT INTO runs(id,repo,number,request,sha,state,result) VALUES(1,'org/repo',7,'agent','${"a".repeat(40)}','Preparing','Agent · command 2');
    COMMIT;`);
  sql(`BEGIN;
    INSERT INTO workflows VALUES('org/repo',1,'${JSON.stringify({ entry: "work", steps: [{ id: "work", type: "write", name: "Fix prices", instructions: "Fix" }] })}');
    INSERT INTO bindings(run,workflow,step) VALUES(1,1,'work');
    INSERT INTO agent_activity(run,kind,title,body,ok,finished) VALUES
      (1,'note','I will look at the tests first.','',1,unixepoch()),
      (1,'command','dotnet test','Exit status 1' || char(10) || '2 failed <b>',0,unixepoch()+70),
      (1,'docker','docker compose up -d',NULL,NULL,NULL);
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
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(api.origin + "/#/runs");
  await page.getByText("Fix prices", { exact: true }).first().click();
  const work = page.getByRole("region", { name: "Agent activity" });
  await work.getByText("I will look at the tests first.").waitFor();
  await work.getByText(/Running/).waitFor();
  await work.getByText(/Failed · 1 min/).waitFor();
  await work.getByText("dotnet test", { exact: true }).click();
  await work.getByText("2 failed <b>").waitFor();
  await page.getByRole("button", { name: "Stop agent" }).waitFor();
  await page.screenshot({ path: "target/agent-activity.png" });
  // Polling adds later entries without a reload.
  sql(
    `INSERT INTO agent_activity(run,kind,title,ok,finished) VALUES(1,'root','apt-get install -y jq',1,unixepoch());`,
  );
  await work.getByText("apt-get install -y jq").waitFor();

  sql(`BEGIN;
    UPDATE agent_activity SET finished=unixepoch(),ok=1 WHERE finished IS NULL;
    INSERT INTO published(run,repo,number,branch,target,start,email,tip,remote,open)
      VALUES(1,'org/repo',7,'mergeyard/7-abc','feature','${"a".repeat(40)}','','${"b".repeat(40)}',8,0);
    UPDATE runs SET state='Done',result='Work finished' WHERE id=1;
    COMMIT;`);
  await page.goto("about:blank");
  await page.goto(api.origin + "/#/runs");
  await page.getByText("Fix prices", { exact: true }).first().click();
  const link = (name) => page.getByRole("link", { name });
  const site = "https://github.com/org/repo/";
  assert.equal(await link(/#8/).getAttribute("href"), site + "pull/8");
  await link(/b{7}/).waitFor();
  await page.screenshot({ path: "target/published-work.png" });
  await page.setViewportSize({ width: 390, height: 800 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );

  // An agent that only reads shows its work too.
  await page.setViewportSize({ width: 1280, height: 900 });
  sql(`BEGIN;
    INSERT INTO workflows VALUES('org/repo',2,'${JSON.stringify({ entry: "look", steps: [{ id: "look", type: "read", name: "Review prices", instructions: "Review" }] })}');
    INSERT INTO runs(id,repo,number,request,sha,state,result) VALUES(2,'org/repo',9,'reader','${"c".repeat(40)}','Preparing','Agent · command 1');
    INSERT INTO bindings(run,workflow,step) VALUES(2,2,'look');
    INSERT INTO agent_activity(run,kind,title) VALUES(2,'command','git show --stat HEAD');
    COMMIT;`);
  await page.goto("about:blank");
  await page.goto(api.origin + "/#/runs");
  await page.getByText("Review prices", { exact: true }).first().click();
  await work.getByText("git show --stat HEAD").waitFor();
  await work.getByText(/Running/).waitFor();
  assert.deepEqual(errors, []);
});
