// Optional browser exercise for the tasks: the list, its filters and the page
// of one task with its people and its work.
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { assistantServer } from "./assistant-fixture.mjs";

const graph = {
  entry: "fix",
  steps: [
    { id: "fix", type: "command", name: "Implement", instructions: "x" },
    {
      id: "ask",
      type: "approval",
      name: "Ask",
      instructions: "Which region?",
      reply: { type: "choice", choices: ["EU", "US"] },
    },
  ],
};
const issue = JSON.stringify({
  kind: "issue",
  triggerId: "ready",
  id: 9,
  number: 12,
  url: "https://github.com/org/one/issues/12",
});
const run = (id, task, number, title, state) =>
  `INSERT INTO runs(id,repo,number,request,sha,state,title,task)
     VALUES(${id},'org/one',${number},'r${id}','${"a".repeat(40)}','${state}','${title}',${task});
   INSERT INTO bindings(run,workflow,step,answer) VALUES(${id},1,'fix',${state === "Done" ? 1 : "NULL"});
   INSERT INTO automatic VALUES(${id},'main',1,1);`;

test("Tasks — the list, a task with its pull request and merge, and who takes care of it", async (t) => {
  const { origin, cookie, call, sql } = await assistantServer(t);
  await call("projects", { repo: "org/one" });
  await call("projects", { repo: "org/two" });
  sql(`BEGIN;
    INSERT INTO workflows VALUES('org/one',1,'${JSON.stringify(graph)}');
    INSERT INTO developers(account,login,bot) VALUES(7,'dana',0),(8,'app[bot]',1);
    INSERT INTO slack_names VALUES('U1','Ada Lovelace'),('C1','general');
    INSERT INTO identities VALUES(1,'github','','5','ada'),(2,'slack','T1','U1','');
    INSERT INTO tasks(id,repo,title,owner) VALUES(1,'org/one','Export as CSV',1),(2,'org/one','Fix the login',NULL),(4,'org/two','Update the docs',NULL);
    INSERT INTO tasks(id,repo,owner) VALUES(3,'org/one',2);
    INSERT INTO requests(id,repo,source,task) VALUES(3,'org/one','issue',1);
    INSERT INTO requests(id,repo,source,team,channel,thread,author,state,task) VALUES(4,'org/one','slack','T1','C1','1700000000.1','U1','Waiting for reply',3);
    INSERT INTO request_messages(request,team,event,ts,author,body) VALUES(4,'T1','e','1700000000.1','U1','Please rename &lt;Send&gt;');
    INSERT INTO request_sources(request,repo,trigger_id,kind,occurrence,snapshot) VALUES(3,'org/one','ready','issue','9','${issue}');
    INSERT INTO task_pulls VALUES('org/one',77,1),('org/one',80,2);
    ${run(501, 1, -3, "Export as CSV", "Done")}
    ${run(502, 1, 77, "Add the export", "Done")}
    ${run(503, 2, 80, "Fix the login", "Blocked")}
    INSERT INTO merged VALUES(502,'main');
    INSERT INTO slack_threads VALUES(1,'T1','D9','Ada Lovelace','m1','UBOT','5.0');
    INSERT INTO runs(id,repo,number,request,sha,state,title,task,result) VALUES(504,'org/one',-3,'r504','${"a".repeat(40)}','Awaiting approval','Export as CSV',NULL,'Which region?');
    INSERT INTO bindings(run,workflow,step) VALUES(504,1,'ask');
    INSERT INTO automatic VALUES(504,'main',1,1);
    COMMIT;`);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  });
  const [name, value] = cookie.split("=");
  await context.addCookies([{ url: origin, name, value }]);
  const page = await context.newPage();
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));

  await page.goto(origin + "/#/runs");
  await page
    .locator("aside")
    .getByRole("button", { name: "Tasks", exact: true })
    .click();
  const rows = page.locator(".taskList tbody tr");
  await rows.first().waitFor();
  assert.equal(await rows.count(), 4);
  const row = rows.filter({ hasText: "Export as CSV" });
  assert.match(await row.innerText(), /Issue #12[\s\S]*PR #77[\s\S]*ada/);
  assert.match(
    await rows.filter({ hasText: "Please rename" }).innerText(),
    /Slack request[\s\S]*Ada Lovelace[\s\S]*Waiting for reply/,
  );
  await page.screenshot({ path: "target/tasks.png" });

  // The search, the status and the person narrow the list.
  await page.getByLabel("Search tasks").fill("#77");
  assert.equal(await rows.count(), 1);
  await page.getByLabel("Search tasks").fill("");
  await page.getByLabel("Status").selectOption("stopped");
  assert.match(await rows.innerText(), /Fix the login/);
  await page.getByLabel("Status").selectOption("");
  await page.getByLabel("Person").selectOption("no owner");
  assert.equal(await rows.count(), 2);
  await page.getByLabel("Person").selectOption({ label: "ada" });
  assert.equal(await rows.count(), 1);

  await row.getByRole("link", { name: "Export as CSV" }).click();
  await page.getByRole("heading", { name: "Task #1", exact: true }).waitFor();
  const work = page.getByRole("region", { name: "Work" });
  assert.deepEqual(await work.locator(".runWhere").allInnerTexts(), [
    "Run #502 · aaaaaaaa",
    "Run #501 · aaaaaaaa",
  ]);
  await work.getByText(/PR #77 merged into main/).waitFor();
  // Each service has a section of its own.
  assert.deepEqual(
    await page
      .locator(".runFacts")
      .evaluateAll((all) =>
        all
          .slice(1)
          .map((s) => [
            s.querySelector("h3").textContent,
            [...s.querySelectorAll("dd")].map((d) => d.textContent),
          ]),
      ),
    [
      ["GitHub", ["#12", "#77"]],
      ["Slack", ["Ada Lovelace"]],
    ],
  );
  const developer = page.getByLabel("Developer", { exact: true });
  assert.deepEqual(await developer.locator("option").allInnerTexts(), [
    "Nobody",
    "dana",
  ]);
  await developer.selectOption({ label: "dana" });
  await page.waitForFunction(
    (el) => !el.disabled && el.selectedOptions[0].textContent === "dana",
    await developer.elementHandle(),
  );
  assert.equal(
    sql(
      "SELECT label FROM tasks t JOIN identities i ON i.id=t.developer WHERE t.id=1",
    ),
    "dana",
  );
  await page.screenshot({ path: "target/task.png" });

  // A run leads back to where it was opened, and names its task.
  await work.getByRole("link", { name: /Run #502/ }).click();
  await page.getByRole("heading", { name: "Run #502", exact: true }).waitFor();
  await page.getByRole("button", { name: "Back to Tasks" }).click();
  await page.getByRole("heading", { name: "Task #1", exact: true }).waitFor();
  await page.goto(origin + "/#/runs/local/502");
  await page
    .locator(".runFacts")
    .getByRole("link", { name: "Export as CSV" })
    .click();
  await page.getByRole("heading", { name: "Task #1", exact: true }).waitFor();

  await page.setViewportSize({ width: 390, height: 780 });
  const fits = (selector) =>
    page
      .locator(selector)
      .evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
  assert(await fits(".runPage"));
  await page.screenshot({ path: "target/task-390.png" });
  await page.getByRole("button", { name: "Back to Tasks" }).click();
  await rows.first().waitFor();
  assert(await fits(".taskList"));
  await page.screenshot({ path: "target/tasks-390.png" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(origin + "/#/runs/local/504");
  const answer = page.getByRole("region", { name: "Approval" });
  const send = answer.getByRole("button", { name: "Send answer" });
  assert(await send.isDisabled());
  assert.equal(await answer.getByText("Always approve").count(), 0);
  await answer.getByLabel("US", { exact: true }).check();
  assert(await send.isEnabled());
  await page.screenshot({ path: "target/answer.png" });
  await page.goto(origin + "/#/tasks/99");
  await page.getByText("This task does not exist any more.").waitFor();
});
