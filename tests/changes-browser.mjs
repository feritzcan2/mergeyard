import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";
import { server } from "./fixture.mjs";

// A coding agent's run without a VM: its recorded work and changes in Chrome.
test("browser — follow a coding agent and review its files", async (t) => {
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
  const encode = (text) => Buffer.from(text).toString("base64");
  const long = Array.from({ length: 60 }, (_, n) => "line " + n);
  const file = (path, base, before, content, mode = "100644") => ({
    path,
    mode: content === null ? "000000" : mode,
    base,
    content: content === null ? null : encode(content),
    ...(before === null ? {} : { before: encode(before) }),
  });
  const draft = [
    file(
      "src/Prices.cs",
      "a",
      long.join("\n"),
      long.with(30, "changed line").toSpliced(50, 1).join("\n"),
    ),
    file("tests/PricesTests.cs", null, null, "new test\n"),
    file("src/Old.cs", "b", "gone\n", null),
    file("assets/logo.bin", "c", "a\0b", "a\0c"),
  ];
  sql(`BEGIN;
    INSERT INTO projects VALUES('org/repo',0);
    INSERT INTO runs(id,repo,number,request,sha,state,result) VALUES(1,'org/repo',7,'agent','${"a".repeat(40)}','Preparing','Agent · command 2');
    COMMIT;`);
  sql(`BEGIN;
    INSERT INTO workflows VALUES('org/repo',1,'${JSON.stringify({ entry: "work", steps: [{ id: "work", agent: "write", name: "Fix prices", instructions: "Fix" }] })}');
    INSERT INTO bindings(run,workflow,step) VALUES(1,1,'work');
    INSERT INTO agent_activity(run,kind,title,body,ok,finished) VALUES
      (1,'note','I will look at the tests first.','',1,unixepoch()),
      (1,'command','dotnet test','Exit status 1' || char(10) || '2 failed <b>',0,unixepoch()+70),
      (1,'docker','docker compose up -d',NULL,NULL,NULL);
    COMMIT;`);
  const browser = await chromium.launch({ channel: "chrome" });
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
    INSERT INTO drafts(run,body) VALUES(1,'${JSON.stringify(draft)}');
    UPDATE runs SET state='Done',result='Work finished' WHERE id=1;
    COMMIT;`);
  await page.goto("about:blank");
  await page.goto(api.origin + "/#/runs");
  await page.getByText("Fix prices", { exact: true }).first().click();
  const changes = page.getByRole("region", { name: "Changed files" });
  await changes.getByText("4 changed files").waitFor();
  await changes.getByText(/1 is a test file/).waitFor();
  const open = (path) => changes.getByText(path, { exact: true }).click();
  await open("src/Prices.cs");
  const lines = changes.locator(".chLines").first();
  await lines.getByText("+ changed line").waitFor();
  assert.deepEqual(await lines.locator(".old").allTextContents(), [
    "- line 30\n",
    "- line 50\n",
  ]);
  assert.equal(await lines.locator(".gap").count(), 3);
  await open("src/Prices.cs");
  await open("src/Old.cs");
  await changes.getByText("- gone").waitFor();
  await open("assets/logo.bin");
  await changes.getByText(/No preview is available/).waitFor();
  await open("src/Prices.cs");
  await page.screenshot({ path: "target/changed-files.png" });
  await page.setViewportSize({ width: 390, height: 800 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  assert.deepEqual(errors, []);
});
