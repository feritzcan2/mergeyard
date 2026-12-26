import { firstTrial } from "./first-fixture.mjs";
import { chromium } from "playwright-core";
import { server } from "./fixture.mjs";
import test from "node:test";
import { createServer } from "node:http";
import assert from "node:assert/strict";
test("browser — pair, trial, access problem and successful retry", async (t) => {
  let fail = true;
  const mock = createServer((req, res) => {
    if (req.url === "/v1/models/example")
      return res.end(JSON.stringify({ type: "model", id: "example" }));
    if (req.url === "/v1/messages") {
      if (fail) res.writeHead(401);
      return res.end(
        JSON.stringify({
          stop_reason: "end_turn",
          content: [{ text: "Review passed." }],
        }),
      );
    }
    res.end(
      JSON.stringify(
        req.url.includes("/files")
          ? [{ filename: "src/a.ts", patch: "+1" }]
          : {
              title: "Handle interrupted payments",
              head: { sha: "abc" },
              base: { sha: "def" },
              changed_files: 1,
            },
      ),
    );
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  t.after(() => mock.close());
  const { origin, code } = await server(t, {
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
    MERGEYARD_ANTHROPIC_KEY: "test",
    MERGEYARD_MODEL: "test",
  });
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  await page.goto(origin);
  await page.getByLabel("Pairing code").fill(code);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByRole("button", { name: "Run trial" }).first().click();
  await page.getByLabel("GitHub repository").fill("org/repo");
  await page.getByLabel("Pull request number").fill("808");
  await page.getByText("Start review").click();
  await page.getByText("Blocked").first().waitFor();
  await page.getByRole("button", { name: /Problems/ }).click();
  await page.getByText(/Review unavailable/).waitFor();
  fail = false;
  await page.getByText("Retry trial").click();
  await page.getByText("Start review").click();
  await page.getByText("Review passed.").waitFor();
  await page.screenshot({ path: "target/review.png" });
  await page.getByRole("button", { name: "Projects", exact: true }).click();
  const environment = page.getByLabel("Execution environment for org/repo");
  assert.equal(await environment.inputValue(), "lima");
  const upcoming = environment.locator(
    'optgroup[label="Coming next"] option:disabled',
  );
  assert.deepEqual(await upcoming.allTextContents(), [
    "Docker",
    "Kubernetes",
    "Remote Runner",
    "Local Process",
  ]);
  await environment.focus();
  await environment.press("ArrowDown");
  assert.equal(await environment.inputValue(), "lima");
  await page.screenshot({ path: "target/projects.png" });
  const desktop = page.viewportSize();
  for (const width of [720, 390]) {
    await page.setViewportSize({ width, height: 700 });
    assert(await environment.isVisible());
    assert(
      await page
        .locator(".projectSettings")
        .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    );
    await page.screenshot({ path: "target/projects-" + width + ".png" });
  }
  await page.setViewportSize(desktop);
  await page.getByText("Draft access · Read only").click();
  await page.getByLabel("Project draft permission").selectOption("limit");
  await page.getByLabel("Allowed directories").fill("src");
  await page.getByRole("button", { name: "Save draft access" }).click();
  await page.getByText("Draft access · src/").waitFor();
  await page.getByRole("button", { name: "Agents", exact: true }).click();
  await page.getByRole("button", { name: "New agent" }).click();
  await page.getByLabel("Agent name").fill("Senior .NET Developer");
  await page.getByLabel("Model ID").fill("example");
  await page.getByLabel("Expertise").fill("Review .NET for reliability");
  await page.getByLabel("Draft directories").fill("src/, tests/");
  await page.getByRole("button", { name: "Create agent" }).click();
  await page.getByText("Senior .NET Developer · v1").waitFor();
  await page.screenshot({ path: "target/agents.png" });
  await page.getByRole("button", { name: "Workflow", exact: true }).click();
  const pick = (n) =>
    page.getByRole("button", { name: new RegExp("^Step " + n + ":") }).click();
  assert.equal(await page.getByText("Remove step").count(), 0);
  await page.getByText("Add step").click();
  for (const [group, pages] of [
    ["Workspace", ["Runs", "Problems", "Requests", "Workflow", "Projects"]],
    ["Administration", ["Agents", "Members", "Connections", "Health"]],
  ]) {
    const actual = await page
      .getByRole("navigation", { name: group })
      .getByRole("button")
      .allTextContents();
    assert.deepEqual(
      actual.map((s) => s.replace(/\d+$/, "")),
      pages,
    );
  }
  await page.getByLabel("Step type for step 1").selectOption("wait");
  assert.equal(await page.getByLabel("Wait in minutes").inputValue(), "5");
  await page.getByLabel("Wait in minutes").fill("10081");
  assert(await page.getByText("Save workflow").isDisabled());
  await page.getByLabel("Wait in minutes").fill("1");
  assert.equal(await page.getByLabel("Next after step 1").count(), 1);
  assert.equal(await page.getByLabel("no after step 1").count(), 0);
  assert.equal(await page.getByText("Try this step").count(), 0);
  await page.getByLabel("Step 1 name").fill("Verify invoices");
  await page.getByLabel("Step type for step 1").selectOption("dotnet");
  await page.getByText("Add step").click();
  await page.getByLabel("Step 2 name").fill("Check failures");
  await page
    .getByLabel("Agent for step 2")
    .selectOption({ label: "Senior .NET Developer · v1" });
  await page.getByLabel("Task instructions").fill("Check invoice settlement.");
  await page.getByLabel("Success criteria").fill("No duplicate charge.");
  await page.getByText("Preview prompt").click();
  await page
    .getByText(
      /Expertise: Review .NET for reliability.*Task: Check invoice settlement.*Success criteria: No duplicate charge/s,
    )
    .waitFor();
  assert(await page.getByText("Save workflow").isDisabled());
  await pick(1);
  await page
    .getByLabel("no after step 1")
    .selectOption({ label: "Check failures" });
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByText("Save workflow").click();
  await page.getByText(/v1 · Automation off/).waitFor();
  await page.reload();
  await page.getByRole("button", { name: "Workflow", exact: true }).click();
  assert.equal(
    await page.getByLabel("Step type for step 1").inputValue(),
    "dotnet",
  );
  assert.equal(
    await page
      .getByLabel("no after step 1")
      .locator("option:checked")
      .textContent(),
    "Check failures",
  );
  await page.getByText("Add step").click();
  await page.getByLabel("Step 3 name").fill("Repair invoice");
  await page.getByLabel("Step type for step 3").selectOption("write");
  await page
    .getByLabel("Agent for step 3")
    .selectOption({ label: "Senior .NET Developer · v1" });
  await page.getByLabel("Source path").fill("tests/Invoice.cs");
  await page.getByText(/Project draft access excludes/).waitFor();
  assert(
    await page.getByRole("button", { name: "Save workflow" }).isDisabled(),
  );
  await page.getByLabel("Source path").fill("src/Invoice.cs");
  await page.getByText("Draft access · src/Invoice.cs").waitFor();
  await page
    .getByLabel("Change instructions")
    .fill("Correct the rounding error");
  await pick(1);
  await page
    .getByLabel("On No, retry via")
    .first()
    .selectOption({ label: "Repair invoice" });
  assert(await page.getByText("Save workflow").isDisabled());
  await pick(3);
  await page
    .getByLabel("yes after step 3")
    .selectOption({ label: "Verify invoices" });
  await pick(1);
  await page.getByLabel("Maximum retries").selectOption("2");
  await pick(3);
  await page.getByText("Previous results (0)").click();
  await page
    .getByRole("checkbox", { name: /Verify invoices.*command log/ })
    .check();
  assert(
    await page.getByRole("checkbox", { name: "Check failures" }).isDisabled(),
  );
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByText("Save workflow").click();
  await page.getByText(/v2 · Automation off/).waitFor();
  await page.reload();
  await page.getByRole("button", { name: "Workflow", exact: true }).click();
  assert.equal(await page.getByLabel("Maximum retries").inputValue(), "2");
  await pick(3);
  await page.getByText("Previous results (1)").waitFor();
  assert.equal(
    await page.getByLabel("Source path").inputValue(),
    "src/Invoice.cs",
  );
  await page.getByText("Add step").click();
  await page.getByLabel("Step 4 name").fill("Propose verified changes");
  await page.getByLabel("Step type for step 4").selectOption("proposal");
  await pick(1);
  await page
    .getByLabel("yes after step 1")
    .selectOption({ label: "Propose verified changes" });
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByText("Save workflow").click();
  await page.getByText(/v3 · Automation off/).waitFor();
  await page.reload();
  await page.getByRole("button", { name: "Workflow", exact: true }).click();
  await pick(4);
  assert.equal(
    await page.getByLabel("Step type for step 4").inputValue(),
    "proposal",
  );
  assert.equal(await page.getByLabel("yes after step 4").count(), 0);
  await page.getByText("Add step").click();
  await page.getByLabel("Step 5 name").fill("Live in staging");
  await page.getByLabel("Step type for step 5").selectOption("deployment");
  await page.getByLabel("Deployment environment").fill("staging");
  await page
    .getByLabel("After merge, start at")
    .selectOption({ label: "Live in staging" });
  await page.getByLabel("Target branch").fill("dev");
  await page.getByText("Add step").click();
  await page.getByLabel("Step 6 name").fill("Check traffic");
  await page.getByLabel("Step type for step 6").selectOption("newrelic");
  await page.getByLabel("Account ID").fill("72");
  await page
    .getByLabel("NRQL")
    .fill("SELECT count(*) AS result FROM Transaction");
  await pick(5);
  await page
    .getByLabel("yes after step 5")
    .selectOption({ label: "Check traffic" });
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByText("Save workflow").click();
  await page.getByText(/v4 · Automation off/).waitFor();
  await page.reload();
  await page.getByRole("button", { name: "Workflow", exact: true }).click();
  assert.equal(await page.getByLabel("Target branch").inputValue(), "dev");
  await pick(6);
  assert.equal(await page.getByLabel("Account ID").inputValue(), "72");
  page.once("dialog", (dialog) => dialog.accept("Invoice checks"));
  await pick(1);
  await page.getByText("Save step").first().click();
  await page.getByLabel("Add saved step").waitFor();
  await page.goto(origin + "/#/team/agents");
  await page.getByText("Invoice checks · v1").waitFor();
  await page.goto(origin + "/#/health");
  await page.getByText("Host capacity").waitFor();
  await page.goto(origin + "/#/projects/org%2Frepo/workflow");
  await page.getByLabel("Add saved step").selectOption("Invoice checks");
  assert.equal(
    await page.getByLabel("Step 7 name").inputValue(),
    "Invoice checks",
  );
  assert.equal(
    await page.getByLabel("Step type for step 7").inputValue(),
    "dotnet",
  );
  assert.equal(await page.getByLabel("yes after step 7").inputValue(), "");
  await page.reload();
  await page.getByLabel("Step 1 name").waitFor();
  await page.screenshot({ path: "target/workflow.png" });
  await pick(2);
  assert.equal(
    await page
      .getByLabel("Agent for step 2")
      .locator("option:checked")
      .textContent(),
    "Senior .NET Developer · v1",
  );
  await pick(1);
  await page.getByText("Ask about this step").first().click();
  await page.getByLabel("Question").fill("Explain failure routing");
  await page.getByText("Start task").click();
  await page.getByText("Review passed.").waitFor();
  await page.getByLabel("Close", { exact: true }).click();
  await page.getByText("Give an agent work").click();
  await page.getByLabel("Question").fill("Explain timeout handling");
  await page.getByLabel("Pull request number").fill("808");
  await page.getByText("Start task").click();
  await page.getByText("Review passed.").waitFor();
  await page.getByLabel("Close", { exact: true }).click();
  await page.getByRole("button", { name: "Requests", exact: true }).click();
  await page.getByText("Link channel").click();
  for (const [label, value] of [
    ["Workspace ID", "T100"],
    ["Channel ID", "C200"],
    ["Requester IDs", "U1,U2"],
    ["Approver IDs", "U3"],
    ["Agent instructions", "Clarify acceptance criteria"],
  ])
    await page.getByLabel(label).fill(value);
  await page.getByText("Save channel").click();
  await page.getByText("org/repo · C200").waitFor();
  await page.getByRole("button", { name: /Problems/ }).click();
  await page.getByText(/Slack requests are offline/).waitFor();
  await page.getByText("Open Requests").click();
  await page.getByText("Configure", { exact: true }).click();
  await page.getByLabel("Enable intake").uncheck();
  await page.getByText("Save channel").click();
  await page.getByText(/T100 · Paused/).waitFor();
  await page.screenshot({ path: "target/requests.png" });
  await page.getByRole("button", { name: "Members" }).click();
  await page.getByLabel("Viewer name").fill("QA viewer");
  await page.getByText("Create code").click();
  const ticket = await page.getByLabel("Viewer code").innerText();
  const viewer = await browser.newPage();
  viewer.setDefaultTimeout(5000);
  viewer.on("pageerror", (err) => errors.push(err.message));
  await viewer.goto(origin);
  await viewer.getByLabel("Pairing code").fill(ticket);
  await viewer.getByRole("button", { name: "Connect", exact: true }).click();
  await viewer.getByText("Handle interrupted payments").first().click();
  await viewer.getByText("Review passed.").waitFor();
  assert.equal(
    await viewer
      .getByText(
        /Step helper|Manual PR task|Give an agent work|Explain timeout/,
      )
      .count(),
    0,
  );
  assert.equal(
    await viewer
      .getByRole("button", {
        name: /Requests|Members|Run trial|Cancel|Run again|Run review trial/,
      })
      .count(),
    0,
  );
  await viewer.goto(origin + "/#/health");
  await viewer.getByText("Administrator access required.").waitFor();
  assert.equal(await viewer.getByText("Host capacity").count(), 0);
  await page.getByRole("button", { name: "Refresh" }).click();
  await page.getByText("QA viewer").waitFor();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByText("Revoke access").click();
  await viewer.getByLabel("Pairing code").waitFor();
  assert.equal(await viewer.getByText("Review passed.").count(), 0);
  assert.deepEqual(errors, []);
});

test("P21 — review three held results together and navigate only their own chain", async (t) => {
  const { origin, cookie, heads, wait, calls, posts } = await firstTrial(t);
  heads.set(31, "31a5");
  heads.set(32, "32a6");
  heads.set(33, "33a7");
  await wait(
    (s) => s.runs.filter((r) => r.state === "Trial ready").length === 3,
  );
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const [name, value] = cookie.split("=");
  await page
    .context()
    .addCookies([
      { url: origin, name, value, httpOnly: true, sameSite: "Strict" },
    ]);
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  page.setDefaultTimeout(7500);
  await page.goto(origin);
  await page.getByRole("button", { name: "Review 3 first results" }).click();
  await page.getByText("First result · No").waitFor();
  assert.equal(posts.length, 0);
  const optIn = page.getByRole("checkbox", { name: /Also accept 2/ });
  assert.equal(await optIn.isChecked(), false);
  await optIn.check();
  const act = page.getByRole("button", { name: "Accept and publish (3)" });
  await act.waitFor();
  await page.screenshot({ path: "target/first-ready.png" });
  await page.setViewportSize({ width: 390, height: 700 });
  assert(
    await page
      .locator(".drawer")
      .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  );
  await page.screenshot({ path: "target/first-390.png" });
  await act.click();
  const chain = page.getByRole("group", { name: "Workflow chain" });
  await chain.getByRole("button", { name: /Manual check/ }).click();
  await page.getByText("Resolve this issue?").waitFor();
  const complete = await wait(
    (s) => s.runs.filter((r) => r.delivery === "Published").length === 3,
  );
  const approved = complete.runs.find((r) => r.number === 31 && r.parent);
  assert.equal(calls.length, 3);
  assert.equal(posts.length, 3);
  assert.deepEqual(posts.map((p) => p.commit_id).sort(), [...heads.values()]);
  assert.equal(await chain.getByRole("button").count(), 2);
  assert.match(page.url(), new RegExp("local/" + approved.id + "$"));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.screenshot({ path: "target/first-chain.png" });
  await chain.getByRole("button", { name: /Check invoices No/ }).click();
  assert.match(page.url(), new RegExp("local/" + approved.parent + "$"));
  assert.deepEqual(errors, []);
});

test("P21D · review a shared edit, respect local edits in another tab and restore", async (t) => {
  const { origin, cookie, repo, step, gate, post, snapshot } =
    await firstTrial(t);
  const saved = { ...step, publish: false, no: null };
  assert.equal(
    await post("profiles", { name: "Checklist", version: 0, step: saved }),
    204,
  );
  assert.equal(await post("projects", { repo: "org/analytics" }), 204);
  assert.equal(
    await post("workflows", {
      repo: "org/analytics",
      version: 0,
      flow: {
        entry: step.id,
        steps: [
          { ...saved, origin: { linked: true, name: "Checklist", version: 1 } },
        ],
      },
    }),
    204,
  );
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const [name, value] = cookie.split("=");
  await context.addCookies([
    { url: origin, name, value, httpOnly: true, sameSite: "Strict" },
  ]);
  const page = await context.newPage(),
    other = await context.newPage();
  const errors = [];
  for (const p of [page, other]) {
    p.on("pageerror", (err) => errors.push(err.message));
    p.setDefaultTimeout(7500);
  }
  await page.goto(origin + "/#/agents");
  await other.goto(origin + "/#/workflow");
  const field = other.getByLabel("Step 1 name").first();
  await field.fill("Local work in progress");
  const btn = (name) => page.getByRole("button", { name, exact: true });
  const modal = page.getByRole("dialog", { name: "Review library change" });
  await btn("Edit").click();
  await page.getByLabel("Expertise").fill("Identify duplicate invoices.");
  await page.getByLabel("Draft directories").fill("src/");
  await btn("Save agent").click();
  await modal.getByText("org/analytics", { exact: true }).waitFor();
  await modal.getByText(repo, { exact: true }).waitFor();
  assert.equal(await modal.getByText("New workflow v2").count(), 2);
  assert(await btn("Apply changes").isDisabled());
  await page.screenshot({ path: "target/impact.png" });
  await page.keyboard.press("Escape");
  await modal.waitFor({ state: "hidden" });
  assert.equal((await snapshot()).agents[0].version, 1);
  await btn("Save agent").click();
  await modal.waitFor();
  await page.setViewportSize({ width: 390, height: 700 });
  assert(await modal.evaluate((e) => e.scrollWidth <= e.clientWidth));
  assert(
    await modal.getByLabel("I understand the change").evaluate((e) => {
      const r = e.getBoundingClientRect();
      return (
        document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === e
      );
    }),
  );
  await page.screenshot({ path: "target/impact-390.png" });
  await modal.getByLabel("I understand the change").check();
  await btn("Apply changes").click();
  await modal.waitFor({ state: "hidden" });
  await other.getByText(/was saved while you edited/).waitFor();
  assert.equal(await field.inputValue(), "Local work in progress");
  await other
    .getByRole("button", { name: "Discard edits and load v2" })
    .click();
  assert.notEqual(await field.inputValue(), "Local work in progress");
  await page.setViewportSize({ width: 1280, height: 800 });
  await btn("Restore previous agent").click();
  await modal.getByText("Review carefully").waitFor();
  await btn("Apply changes").click();
  await page
    .getByRole("heading", { name: "Test agent · v3", exact: true })
    .waitFor();
  await btn("Edit saved step").click();
  await page.getByLabel("Shared task").fill("Look for repeated payments.");
  await btn("Review changes").click();
  await modal.getByText("org/analytics", { exact: true }).waitFor();
  assert.equal(await modal.getByText(repo, { exact: true }).count(), 0);
  await btn("Apply changes").click();
  await page.getByText("Checklist · v2").waitFor();
  const end = await snapshot();
  assert.equal(end.projects.find((p) => p.repo === repo).workflow, 3);
  assert.equal(
    end.projects.find((p) => p.repo === "org/analytics").workflow,
    4,
  );
  assert.deepEqual(errors, []);
});
