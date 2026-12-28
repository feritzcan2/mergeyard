// Optional browser exercise for a suggestion after a long run: where it is
// listed, how it reads, and the change that Assistant prepares from it.
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { assistantServer } from "./assistant-fixture.mjs";

const repo = "org/shop";
const step = {
  id: "unit",
  name: "Unit tests",
  type: "command",
  instructions: "npm test || exit 10",
};
const detail =
  "Run the tests in UTC\n\nThe run took **25 minutes**. Twelve tests failed because of the time zone.\n\n- Add `TZ=UTC` in front of `npm test`.\n- It saves about 10 minutes.";

test("browser — a suggestion after a long run becomes a change to check", async (t) => {
  const api = await assistantServer(t);
  await api.call("projects", { repo });
  const flow = { entry: step.id, steps: [step] };
  await api.call("workflows", { repo, version: 0, flow });
  api.sql(`BEGIN;
    INSERT INTO runs(id,repo,number,request,sha,title,state,result,updated)
      VALUES(2,'${repo}',7,'r2','${"a".repeat(40)}','Round prices','Done','Passed',unixepoch());
    INSERT INTO bindings(run,workflow,step,answer) VALUES(2,1,'unit',1);
    INSERT INTO run_work(run,worked) VALUES(2,1500);
    INSERT OR REPLACE INTO advice(run,step,digest,state,text) VALUES(2,'unit','','Looked','${detail}');
    INSERT OR REPLACE INTO problems(repo,code,detail,run) VALUES('${repo}','advice-unit','${detail}',2);
    COMMIT;`);
  api.suggest("Prepare the change that you suggested for this run.", {
    kind: "step",
    name: "unit",
    fields: { instructions: "TZ=UTC npm test || exit 10" },
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  });
  const [name, value] = api.cookie.split("=");
  await context.addCookies([{ url: api.origin, name, value }]);
  const page = await context.newPage();
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto(api.origin + "/#/problems?project=org%2Fshop");
  await page.getByText("Suggestions from Assistant").waitFor();
  const row = page.locator("article", { hasText: "Run the tests in UTC" });
  // The reasons are for the page of the run.
  assert.doesNotMatch(await row.innerText(), /Twelve tests/);
  await page.screenshot({ path: "target/advice-list.png" });
  await row.getByRole("button", { name: "Read the suggestion" }).click();

  const part = page.getByRole("region", { name: "Suggestion" });
  await part.getByText("Run the tests in UTC").waitFor();
  await part.getByText("Details").click();
  await part.getByText("Twelve tests failed").waitFor();
  await page.screenshot({ path: "target/advice-run.png" });
  await page.setViewportSize({ width: 390, height: 700 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  );
  await page.setViewportSize({ width: 1280, height: 800 });

  await part.getByRole("button", { name: "Prepare this change" }).click();
  const save = page.getByRole("button", { name: "Save workflow" });
  await save.waitFor();
  await page.screenshot({ path: "target/advice-change.png" });
  const asked = api.requests.filter((r) =>
    r.messages[0].content.startsWith("Prepare the change"),
  );
  assert.equal(asked.length, 1);
  assert.equal((await api.snapshot()).projects[0].workflow, 1);

  // The suggestion is settled with the change.
  await save.click();
  await save.waitFor({ state: "hidden" });
  const left = (await api.snapshot()).problems;
  assert.deepEqual(
    left.filter((p) => p.code === "advice-unit"),
    [],
  );
  assert.deepEqual(errors, []);
});
