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
    INSERT INTO projects VALUES('org/repo');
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
  const work = page.getByRole("region", { name: "Activity" });
  await work.getByText("I will look at the tests first.").waitFor();
  await work.getByText(/Running/).waitFor();
  await work.getByText(/Failed · 1 min/).waitFor();
  await work.getByText("dotnet test", { exact: true }).click();
  await work.getByText("2 failed <b>").waitFor();
  const look = {
    title: "Container",
    facts: [
      { name: "CPU", value: "167%", live: true },
      { name: "Most memory seen", value: "1.5 GB of 3.8 GB", live: false },
    ],
    parts: [
      {
        id: "a",
        name: "db",
        about: "mongo:7",
        state: "Up 2 minutes",
        log: "Ready <b>",
      },
    ],
  };
  sql(`INSERT INTO run_looks VALUES(1,'${JSON.stringify(look)}')`);
  const place = page.getByRole("region", { name: "Container" });
  await place.getByText("167%").waitFor();
  await place.getByText("db · mongo:7").click();
  await place.getByText("Ready <b>").waitFor();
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
  // What was only true during the work is gone.
  await place.getByText("1.5 GB of 3.8 GB").waitFor();
  assert.equal(await place.getByText("167%").count(), 0);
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

  // Assistant's work on a technical problem has a box of its own.
  const box = page.getByRole("region", { name: "Assistant", exact: true });
  assert.equal(await box.count(), 0);
  sql(`BEGIN;
    UPDATE agent_activity SET finished=unixepoch(),ok=1 WHERE run=2;
    INSERT INTO agent_activity(run,kind,title,ok,finished) VALUES
      (2,'note','{"technicalError":"No feed"}',1,unixepoch());
    INSERT INTO agent_activity(run,kind,title) VALUES
      (2,'repair','No sign-in to the feed.'),(2,'command','curl feed');
    INSERT INTO events(run) VALUES(2);
    COMMIT;`);
  await box.getByText("Assistant is solving a technical problem").waitFor();
  await box.getByText("curl feed").waitFor();
  assert.equal(await work.getByText("curl feed").count(), 0);
  assert.equal(await work.getByText("technicalError").count(), 0);
  const toggle = page.getByRole("button", {
    name: "Conversation",
    exact: true,
  });
  await page.getByTitle("Assistant is working").waitFor();
  assert.notEqual(
    await toggle.evaluate((el) => getComputedStyle(el).animationName),
    "none",
  );
  await page.screenshot({ path: "target/repair-live.png" });
  sql(`BEGIN;
    UPDATE agent_activity SET finished=unixepoch(),ok=0 WHERE run=2 AND finished IS NULL;
    INSERT INTO agent_activity(run,kind,title,ok,finished) VALUES
      (2,'repaired','Not solved: a person must provide a token.',0,unixepoch());
    UPDATE runs SET state='Blocked',result='No sign-in to the feed.' WHERE id=2;
    INSERT INTO events(run) VALUES(2);
    COMMIT;`);
  await box.getByText("Assistant could not solve it alone").waitFor();
  await box.getByText("a person must provide a token").waitFor();
  await box.getByText("What Assistant did").click();
  await box.getByText("curl feed").waitFor();
  await page.screenshot({ path: "target/repair-done.png" });

  // It asks in the conversation, with a protected field for the secret.
  sql(`BEGIN;
    INSERT INTO repairs(run,computer,problem,report,solved)
      VALUES(2,'x','No sign-in to the feed.','The feed answers 401.',0);
    INSERT INTO repair_asks(run,body) VALUES(2,'{"question":"Which token opens the feed?","values":[{"name":"FEED","label":"Token of the feed"}]}');
    INSERT INTO events(run) VALUES(2);
    COMMIT;`);
  // The conversation opens by itself, and only once.
  const talk = page.getByRole("group", { name: "Assistant on run #2" });
  await talk.getByText("Which token opens the feed?").waitFor();
  await page.getByRole("button", { name: "Close assistant" }).click();
  await page.getByText("Assistant needs you for run #2").waitFor();
  await page.getByTitle("Assistant needs you").waitFor();
  await box.getByRole("button", { name: "Answer Assistant" }).click();
  const token = talk.getByLabel("Token of the feed");
  assert.equal(await token.getAttribute("type"), "password");
  const retry = talk.getByRole("button", { name: "Save and retry" });
  assert.ok(await retry.isDisabled());
  await token.fill("abc");
  await page.screenshot({ path: "target/repair-ask.png" });
  await retry.click();
  await page.getByText(/^Saved\./).waitFor();
  assert.equal(await talk.count(), 0);

  // Other settings show what changes, and can be refused.
  sql(`BEGIN;
    UPDATE runs SET number=99 WHERE id>2;
    UPDATE runs SET state='Blocked' WHERE id=2;
    INSERT INTO repair_asks(run,body) VALUES(2,'{"question":"The build needs more memory.","values":[],"settings":{"settings":{"memory":"8"}},"changes":[{"name":"Memory in GB","before":"4","after":"8","about":null}]}');
    INSERT INTO events(run) VALUES(2);
    COMMIT;`);
  await talk.getByText("The build needs more memory.").waitFor();
  await talk.getByText("Memory in GB").waitFor();
  assert.ok(
    await talk.getByRole("button", { name: "Test and retry" }).isEnabled(),
  );
  await page.screenshot({ path: "target/repair-settings.png" });
  await talk.getByRole("button", { name: "Keep present settings" }).click();
  await page.getByText("The present settings stay.").waitFor();

  // Work outside shows its plan, and its commands once it is allowed.
  sql(`BEGIN;
    INSERT INTO repair_asks(run,body) VALUES(2,'{"question":"Docker has too little memory.","values":[],"outside":"Set the memory of Docker from 4 to 8 GB.","place":{"computer":"Desk","about":"x"}}');
    INSERT INTO events(run) VALUES(2);
    COMMIT;`);
  await talk.getByText("Set the memory of Docker from 4 to 8 GB.").waitFor();
  await talk.getByText(/It works directly on Desk/).waitFor();
  await talk
    .getByRole("button", { name: "Allow once" })
    .scrollIntoViewIfNeeded();
  await page.screenshot({ path: "target/repair-outside.png" });
  sql(`BEGIN;
    INSERT INTO outside_work(repo,run,ask,computer,approved,plan) SELECT (SELECT repo FROM runs WHERE id=2),2,max(id),'desk','Me','Plan' FROM repair_asks;
    INSERT INTO agent_activity(run,kind,title) VALUES(2,'repair','Set the memory'),(2,'command','docker info');
    INSERT INTO events(run) VALUES(2);
    COMMIT;`);
  await talk.getByText("docker info").waitFor();
  await talk.getByRole("button", { name: "Stop Assistant" }).waitFor();
  await page.screenshot({ path: "target/repair-outside-live.png" });
  sql(`BEGIN;
    UPDATE outside_work SET state='failed',report='It is in use.';
    INSERT INTO events(run) VALUES(2);
    COMMIT;`);
  await talk.getByText("Last time: It is in use.").waitFor();
  await talk.getByRole("button", { name: "Do not allow" }).click();
  await page.getByText("Assistant does not work outside.").waitFor();
  assert.equal(await talk.count(), 0);

  // What it repaired stays in the conversation until somebody dismisses it.
  sql(`BEGIN;
    UPDATE agent_activity SET finished=unixepoch(),ok=1 WHERE run=2 AND finished IS NULL;
    UPDATE runs SET state='Preparing',updated=unixepoch() WHERE id=2;
    UPDATE repairs SET solved=1,report='The tool is there again.' || char(10,10) || 'Cause: its image had no jq.' WHERE run=2;
    INSERT INTO events(run) VALUES(2);
    COMMIT;`);
  await talk.getByText("The tool is there again.").waitFor();
  assert.ok(await talk.getByText("Cause: its image had no jq.").isHidden());
  await talk.getByText("What Assistant found and did").click();
  await talk.getByText("Cause: its image had no jq.").waitFor();
  assert.match(
    await talk.getByRole("link", { name: "Open run" }).getAttribute("href"),
    /^#\/runs\/local\/2/,
  );
  await talk.scrollIntoViewIfNeeded();
  await page.screenshot({ path: "target/repair-repaired.png" });
  // It is no work any more, and no question.
  assert.equal(await page.getByTitle("Assistant is working").count(), 0);
  await page.getByRole("button", { name: "Close assistant" }).click();
  await page
    .getByText("Assistant repaired a technical problem of run #2")
    .waitFor();
  // The button stands out until then.
  const told = page.getByTitle("Assistant repaired a problem");
  await told.waitFor();
  assert.match(await toggle.getAttribute("class"), /paAsks/);
  await page.screenshot({ path: "target/repair-told.png" });
  // It is there after a reload too, but not a day later.
  await page.reload();
  const read = page.getByRole("button", { name: "Read", exact: true });
  await read.waitFor();
  const at = (seconds) =>
    sql(`BEGIN;
      UPDATE runs SET updated=unixepoch()-${seconds} WHERE id=2;
      INSERT INTO events(run) VALUES(2);
      COMMIT;`);
  at(90000);
  await read.waitFor({ state: "detached" });
  at(0);
  await read.click();
  await talk.getByRole("button", { name: "Dismiss" }).click();
  await talk.waitFor({ state: "detached" });
  await page.reload();
  await toggle.waitFor();
  await box.waitFor();
  assert.equal(await read.count(), 0);
  assert.equal(await told.count(), 0);
  assert.equal(await talk.count(), 0);
  assert.deepEqual(errors, []);
});
