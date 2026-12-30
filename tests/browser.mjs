import { makeWorkflowExample } from "./workflow-map-fixture.mjs";
import { assistantData, assistantServer } from "./assistant-fixture.mjs";
import { firstTrial } from "./first-fixture.mjs";
import { chromium } from "playwright-core";
import { commit, server } from "./fixture.mjs";
import test from "node:test";
import { createServer } from "node:http";
import assert from "node:assert/strict";
test("browser — pair, trial, access problem and successful retry", async (t) => {
  let fail = true;
  const mock = createServer((req, res) => {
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
              head: {
                sha: commit("abc"),
                repo: { full_name: "org/repo" },
              },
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
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  await page.goto(origin);
  await page.getByLabel("Pairing code").fill(code);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page
    .getByRole("heading", { name: "Set up your first project" })
    .waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Test a review" }).count(),
    0,
  );
  await page.evaluate(() =>
    fetch("/api/v1/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "org/repo" }),
    }),
  );
  await page.getByRole("button", { name: "Test a review" }).first().click();
  await page.getByLabel("GitHub repository").selectOption("org/repo");
  await page.getByLabel("Pull request number").fill("808");
  await page.getByRole("button", { name: "Start test" }).click();
  await page.getByText("Technical error").first().waitFor();
  await page.getByRole("button", { name: /Needs attention/ }).click();
  await page.getByText(/API Error: 401/).waitFor();
  fail = false;
  await page.getByRole("button", { name: "Test again" }).click();
  await page.getByRole("button", { name: "Start test" }).click();
  await page.getByText("Review passed.").waitFor();
  await page.screenshot({ path: "target/review.png" });
  await page.getByRole("button", { name: "Runtime", exact: true }).click();
  const place = page.getByLabel("Computer for org/repo");
  // There is something to choose once a second computer is connected.
  await page.getByRole("button", { name: "Open Computers" }).waitFor();
  assert.equal(await place.count(), 0);
  await page.route("**/api/v1/snapshot", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.projects[0].computer = "desk";
    json.computers.push({ ...json.computers[0], id: "second", name: "Second" });
    await route.fulfill({ response, json });
  });
  await page.reload();
  assert.equal(await place.inputValue(), "desk");
  await page.screenshot({ path: "target/projects.png" });
  const desktop = page.viewportSize();
  for (const width of [720, 390]) {
    await page.setViewportSize({ width, height: 700 });
    assert(await place.isVisible());
    assert(
      await page
        .locator(".projectSettings")
        .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    );
    await page.screenshot({ path: "target/projects-" + width + ".png" });
  }
  await page.unroute("**/api/v1/snapshot");
  await page.reload();
  await page.setViewportSize(desktop);
  await page.getByRole("button", { name: "Agents", exact: true }).click();
  await page.getByRole("button", { name: "New agent" }).click();
  await page.getByLabel("Agent name").fill("Senior .NET Developer");
  await page.locator("select[name=model]").selectOption("");
  await page.getByRole("textbox", { name: /^Model ID/ }).fill("example");
  await page.getByLabel("Expertise").fill("Review .NET for reliability");
  await page.getByRole("button", { name: "Create agent" }).click();
  await page.getByText("Senior .NET Developer · v1").waitFor();
  await page.screenshot({ path: "target/agents.png" });
  await page.getByRole("button", { name: "Workflow", exact: true }).click();
  await page.getByText("No workflow yet").waitFor();
  assert.equal(
    await page
      .getByRole("button", { name: /^Add step|^Save workflow|^Remove step/ })
      .count(),
    0,
  );
  // Needs attention is listed only while something waits there.
  for (const [group, pages] of [
    ["Project", ["Workflow", "Tasks", "Runs", "Runtime", "Settings"]],
    ["Server", ["Agents", "Developers", "Computers", "Members", "Health"]],
    ["Integrations", ["GitHub", "Slack", "Jira"]],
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
  await page.getByRole("button", { name: "Health", exact: true }).click();
  // Work starts on the page that lists it.
  assert.equal(
    await page
      .getByRole("button", { name: /Ask an agent|Test a review/ })
      .count(),
    0,
  );
  await page.locator("aside").getByRole("button", { name: /^Runs/ }).click();
  await page.getByRole("button", { name: "Ask an agent" }).click();
  await page.getByLabel("Question").fill("Explain timeout handling");
  await page.getByLabel("Pull request number").fill("808");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await page.getByText("Review passed.").waitFor();
  await page.getByRole("button", { name: "Back to Runs" }).click();
  // A channel linked earlier, whose workspace is no longer connected.
  assert.equal(
    await page.evaluate(
      async (link) =>
        (
          await fetch("/api/v1/slack/links", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(link),
          })
        ).status,
      {
        repo: "org/repo",
        team: "T100",
        channel: "C200",
        requesters: "U1,U2",
        approvers: "U3",
        prompt: "Clarify acceptance criteria",
        enabled: true,
      },
    ),
    204,
  );
  await page.getByRole("button", { name: /Needs attention/ }).click();
  await page.getByText(/Slack requests are offline/).waitFor();
  await page.getByText("Open Slack").click();
  await page.getByRole("heading", { name: "C200 org/repo" }).waitFor();
  await page.getByRole("button", { name: "Edit · C200" }).click();
  await page.getByLabel("Accept requests from this channel").uncheck();
  await page.getByText("Save channel").click();
  await page.getByText("Paused", { exact: true }).waitFor();
  // Without tokens the page is not split, even with a linked channel.
  assert.equal(await page.getByRole("tab").count(), 0);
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
      .getByText(/Step helper|Manual PR task|Ask an agent|Explain timeout/)
      .count(),
    0,
  );
  assert.equal(
    await viewer
      .getByRole("button", {
        name: /Requests|Members|Test |Cancel|Retry|Notify me/,
      })
      .count(),
    0,
  );
  await viewer.goto(origin + "/#/workflow");
  await viewer.getByText("Administrator access required.").waitFor();
  assert.equal(
    await viewer.getByRole("region", { name: /Assistant for/ }).count(),
    0,
  );
  await viewer.goto(origin + "/#/health");
  await viewer.getByText("Administrator access required.").waitFor();
  assert.equal(await viewer.getByText("jobs running").count(), 0);
  await page.getByRole("button", { name: "Refresh" }).click();
  await page.getByText("QA viewer").waitFor();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByText("Revoke access").click();
  await viewer.getByLabel("Pairing code").waitFor();
  assert.equal(await viewer.getByText("Review passed.").count(), 0);
  assert.deepEqual(errors, []);
});

test("P21 — review three held results together and navigate only their own chain", async (t) => {
  const { origin, cookie, heads, wait, calls } = await firstTrial(t);
  heads.set(31, "31a5");
  heads.set(32, "32a6");
  heads.set(33, "33a7");
  await wait(
    (s) => s.runs.filter((r) => r.state === "Trial ready").length === 3,
  );
  const browser = await chromium.launch();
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
  await page.goto(origin + "/#/runs");
  await page
    .locator("aside")
    .getByRole("button", { name: /^Needs attention\s*3$/ })
    .waitFor();
  await page.waitForFunction(() => /^\(\d+\) MergeYard$/.test(document.title));
  // The one that waits longest comes first.
  const waiting = page.getByRole("region", { name: "Waiting for your answer" });
  assert.equal(await waiting.locator(".runRow").count(), 3);
  await waiting.locator(".runRow").first().click();
  await page.getByText("First result · No").waitFor();
  const optIn = page.getByRole("checkbox", { name: /Also accept 2/ });
  assert.equal(await optIn.isChecked(), false);
  await optIn.check();
  const act = page.getByRole("button", { name: "Accept result (3)" });
  await act.waitFor();
  await page.screenshot({ path: "target/first-ready.png" });
  await page.setViewportSize({ width: 390, height: 700 });
  assert(
    await page
      .locator(".runPage")
      .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  );
  await page.screenshot({ path: "target/first-390.png" });
  await act.click();
  const chain = page.getByRole("group", { name: "Workflow chain" });
  await chain.getByRole("button", { name: /Manual check/ }).click();
  await page.getByText("Resolve this issue?").waitFor();
  const complete = await wait(
    (s) => s.runs.filter((r) => r.state === "Done").length === 3,
  );
  const approved = complete.runs.find((r) => r.number === 31 && r.parent);
  // Every step says what the whole chain works on.
  assert.equal(approved.title, "Handle invoice 31");
  assert.equal(calls.length, 3);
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
  const browser = await chromium.launch();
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
  const field = other.getByLabel("Message", { exact: true });
  await field.fill("Local work in progress");
  const btn = (name) => page.getByRole("button", { name, exact: true });
  const modal = page.getByRole("dialog", { name: "Review library change" });
  await btn("Edit").click();
  await page.getByLabel("Expertise").fill("Identify duplicate invoices.");
  await btn("Save agent").click();
  await modal.getByText("org/analytics", { exact: true }).waitFor();
  await modal.getByText(repo, { exact: true }).waitFor();
  assert.equal(await modal.getByText("New workflow v2").count(), 2);
  await page.screenshot({ path: "target/impact.png" });
  await page.keyboard.press("Escape");
  await modal.waitFor({ state: "hidden" });
  assert.equal((await snapshot()).agents[0].version, 1);
  await btn("Save agent").click();
  await modal.waitFor();
  await page.setViewportSize({ width: 390, height: 700 });
  assert(await modal.evaluate((e) => e.scrollWidth <= e.clientWidth));
  assert(
    await btn("Apply changes").evaluate((e) => {
      const r = e.getBoundingClientRect();
      return (
        document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === e
      );
    }),
  );
  await page.screenshot({ path: "target/impact-390.png" });
  await btn("Apply changes").click();
  await modal.waitFor({ state: "hidden" });
  await other.getByText(/v2 · /).first().waitFor();
  assert.equal(await field.inputValue(), "Local work in progress");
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
  await modal.getByText("Runs on · Desk", { exact: true }).waitFor();
  assert.equal(await modal.getByText(repo, { exact: true }).count(), 0);
  await btn("Apply changes").click();
  await page.getByText("Checklist · v2").waitFor();
  const end = await snapshot();
  assert.equal(end.projects.find((p) => p.repo === repo).workflow, 3);
  assert.equal(
    end.projects.find((p) => p.repo === "org/analytics").workflow,
    4,
  );
  // A choice in the table is saved at once, also where workflows change.
  await page
    .getByLabel("Runtime of Test agent", { exact: true })
    .selectOption("codex");
  await page
    .getByRole("heading", { name: "Test agent · v4", exact: true })
    .waitFor();
  assert.equal(await modal.count(), 0);
  const now = await snapshot();
  assert.equal(JSON.parse(now.agents[0].body).provider, "codex");
  assert.equal(now.projects.find((p) => p.repo === repo).workflow, 4);
  assert.deepEqual(errors, []);
});

test("P22D · design, refine, approve and inspect a workflow through the scoped conversation", async (t) => {
  const api = await assistantServer(t);
  const { origin, cookie, call, suggest, snapshot, requests, responses } = api;
  const repo = "org/payments",
    other = "org/analytics";
  for (const name of [repo, other]) await call("projects", { repo: name });
  // This project stays manual. Its first workflow starts nothing.
  await call("policy", { repo, watch: false });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
  });
  const [name, value] = cookie.split("=");
  await page
    .context()
    .addCookies([
      { url: origin, name, value, httpOnly: true, sameSite: "Strict" },
    ]);
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  page.setDefaultTimeout(7500);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const panel = page.getByRole("region", { name: "Assistant for " + repo });
  const field = panel.getByLabel("Message", { exact: true });
  const review = button("Apply");
  const plan = page.getByRole("group", { name: "Proposed plan" });
  const send = async (message, status = 200) => {
    const done = page.waitForResponse((r) =>
      r.url().endsWith("/" + repo + "/assistant"),
    );
    await field.fill(message);
    await field.press("Enter");
    const result = await done;
    assert.equal(result.status(), status, await result.text());
    await panel.getByText("Working…").waitFor({ state: "hidden" });
  };
  const press = async (name) => {
    const confirmation = page.waitForRequest(
      (r) => r.method() === "POST" && r.url().endsWith("/api/v1/changes/apply"),
    );
    await button(name).click();
    assert.equal((await confirmation).postDataJSON().acknowledge, true);
  };
  // A workflow is saved below its map.
  const draft = page.getByRole("region", {
    name: "Workflow draft for " + repo,
  });
  const notes = page.getByRole("group", { name: "Before you save" });
  const save = async () => {
    await press("Save workflow");
    await draft.waitFor({ state: "hidden" });
  };
  const snap = async () =>
    (await snapshot()).projects.find((p) => p.repo === repo);
  await page.goto(origin + "/#/projects/org%2Fpayments/workflow");
  await panel.waitFor();
  await page.getByText("No workflow yet").waitFor();
  assert.equal(
    await page
      .getByRole("button", {
        name: /^Add step|^Add saved step|^Save workflow|^Remove step|^Test this step|^Test a review/,
      })
      .count(),
    0,
  );
  assert.equal(
    await page.locator(".wf input,.wf select,.wf textarea").count(),
    0,
  );
  await page.screenshot({ path: "target/assistant-empty.png" });
  suggest("Create the Payments reviewer", {
    kind: "agent",
    mode: "create",
    name: "Payments",
    fields: { expertise: "Look for concurrency issues." },
  });
  await send("Create the Payments reviewer");
  await plan.getByText("Details", { exact: true }).click();
  await plan.getByText("Look for concurrency issues.").waitFor();
  assert.equal((await snapshot()).agents.length, 0);
  await press("Apply");
  await review.waitFor({ state: "hidden" });
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal((await snapshot()).agents.length, 1);
  const flow = {
    entry: "verify",
    merged: [{ entry: "deployed", branch: "dev" }],
    steps: [
      {
        type: "command",
        instructions: "npm test",
        id: "verify",
        name: "Verify invoices",
        no: "review",
        retry: { target: "fix", limit: 2 },
      },
      {
        type: "read",
        id: "review",
        actor: "@only",
        name: "Check failures",
        instructions: "Explain the failing checks.",
        criteria: "The failed check is recoverable.",
        inputs: ["verify"],
      },
      {
        type: "write",
        id: "fix",
        actor: "Payments",
        name: "Repair invoice",
        instructions: "Repair only the failed check.",
        yes: "verify",
        inputs: ["verify"],
      },
      {
        type: "deployment",
        id: "deployed",
        name: "Live in staging",
        instructions: "Staging",
        check: { timeout: 120, interval: 10 },
        yes: "traffic",
      },
      {
        type: "deployment",
        id: "traffic",
        name: "Check traffic",
        instructions: "Production",
        check: { interval: 5, timeout: 80 },
      },
    ],
  };
  suggest(
    "Check invoices on PRs and traffic after merges",
    { kind: "workflow", flow },
    "I prepared the steps for review.",
  );
  await send("Check invoices on PRs and traffic after merges");
  await draft.waitFor();
  assert.equal(await review.count(), 0);
  assert.equal(await draft.getByText("Payments", { exact: true }).count(), 2);
  assert.equal((await snap()).workflow, 0);
  suggest("Wait three minutes after Check traffic", {
    kind: "addStep",
    after: "Check traffic",
    branch: "yes",
    step: { type: "wait", id: "pause", name: "Settle", delayMinutes: 3 },
  });
  await send("Wait three minutes after Check traffic");
  responses.set("change it", 503);
  await send("change it", 502);
  await panel.getByRole("alert").waitFor();
  await button("Save workflow").waitFor();
  assert.equal(await field.inputValue(), "change it");
  suggest("Actually make it five minutes", {
    kind: "revise",
    fields: { delayMinutes: 5 },
  });
  await send("Actually make it five minutes");
  await send("Evet, uygula");
  await panel.getByText(/chat message cannot approve/).waitFor();
  assert.equal((await snap()).workflow, 0);
  await draft.getByText("Wait 5 min").waitFor();
  await notes.getByText(/ notes about single steps$/).click();
  await notes
    .getByText(/^Repair invoice · Runs a coding agent/)
    .waitFor({ state: "attached" });
  await page.screenshot({ path: "target/assistant-review.png" });
  await page.setViewportSize({ width: 390, height: 720 });
  // However long the notes are, the button to save stays in view beside them.
  assert(await panel.evaluate((e) => e.clientWidth >= e.scrollWidth - 1));
  assert(
    await button("Save workflow").evaluate((e) => {
      const r = e.getBoundingClientRect();
      return (
        document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === e
      );
    }),
  );
  await page.screenshot({ path: "target/assistant-review-390.png" });
  await save();
  assert.equal((await snap()).workflow, 1);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.reload();
  await page.getByText(/v1 · Automation off/).waitFor();
  assert.equal(
    await page.locator(".wf input,.wf select,.wf textarea").count(),
    0,
  );
  const pick = (n) =>
    page.getByRole("button", { name: new RegExp("^Step " + n + ":") }).click();
  await pick(1);
  await page.getByRole("group", { name: "Step 1 details" }).waitFor();
  // The details stand beside the map, and the line to write in below both.
  const box = (s) => page.locator(s).filter({ visible: true }).boundingBox();
  const [map, side, body, line] = await Promise.all(
    [".wfMap", ".wfSide", ".body", ".assistant"].map(box),
  );
  assert(side.x >= map.x + map.width - 1);
  assert(line.y >= body.y + body.height - 1);
  assert(Math.abs(line.y + line.height - 800) < 1);
  await page.screenshot({ path: "target/workflow.png" });
  await button("Close details").click();
  await page.locator(".wfSide").waitFor({ state: "detached" });
  await pick(3);
  await page.getByText("Repair only the failed check.").first().waitFor();
  await page.getByText("Preview prompt").click();
  await page.getByText(/System instructions/).waitFor();
  assert.match(
    await page.locator(".wfPreview").innerText(),
    /Look for concurrency issues/,
  );
  await pick(5);
  await page.getByText("every 5 min, for up to 80 min").waitFor();
  await pick(6);
  await page.getByText("5 minutes", { exact: true }).waitFor();
  await button("Discuss this step").click();
  await panel.getByText(/Step · Settle · v1/).waitFor();
  // The conversation from before the reload is back.
  assert((await panel.locator(".pa-you").count()) > 0);
  await panel.getByPlaceholder("Discuss this step…").waitFor();
  await button("Whole workflow").click();
  assert.equal(await panel.locator(".paFocus").count(), 0);
  await button("Discuss this step").click();
  await panel.getByText(/Step · Settle · v1/).waitFor();
  await page.screenshot({ path: "target/assistant-focused.png" });
  suggest("Make this a 9 minute wait", {
    kind: "step",
    name: "@selected",
    fields: { delayMinutes: 9 },
  });
  await send("Make this a 9 minute wait");
  await draft.getByText("Wait 9 min").waitFor();
  await draft.getByText("Changed", { exact: true }).waitFor();
  assert.equal(await notes.locator("li").count(), 0);
  await save();
  await page.getByText(/v2 · Automation off/).waitFor();
  await page.getByText("9 minutes", { exact: true }).waitFor();
  // Its card stays selected, so it is still what a message is about.
  await panel.getByText(/Step · Settle · v2/).waitFor();
  suggest("Exclude bob", {
    kind: "project",
    operation: { type: "developers", add: ["bob"] },
  });
  await send("Exclude bob");
  await plan.getByText("Details", { exact: true }).click();
  await plan.getByText("After · bob").waitFor();
  await button("Discard").click();
  await panel.getByText("Excluded GitHub accounts · Discarded").waitFor();
  await panel.getByText("Settle · Wait 9 minutes · Applied").waitFor();
  assert.equal((await snap()).excluded, "");
  await page.setViewportSize({ width: 390, height: 720 });
  assert.equal(await page.locator(".assistant").count(), 1);
  assert(await panel.evaluate((e) => e.scrollWidth <= e.clientWidth + 1));
  assert(
    await button("Close assistant").evaluate((e) => {
      const r = e.getBoundingClientRect();
      return e.contains(
        document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
      );
    }),
  );
  await page.screenshot({ path: "target/assistant-390.png" });
  await button("Close assistant").click();
  await panel.getByRole("log").waitFor({ state: "hidden" });
  assert(await field.isVisible());
  assert(
    await page
      .locator(".wf")
      .evaluate((e) => e.clientWidth >= e.scrollWidth - 1),
  );
  // The pages are behind one button, and every one of them is in reach there.
  const menu = page.locator("aside").getByRole("button", { name: /^Menu/ });
  assert.equal(await page.locator("aside nav button:visible").count(), 0);
  await menu.click();
  assert.equal(await page.locator("aside nav button:visible").count(), 13);
  assert(
    await page
      .locator("aside")
      .evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
  );
  await page.screenshot({ path: "target/menu-390.png" });
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("aside nav button:visible").count(), 0);
  await page.screenshot({ path: "target/workflow-390.png" });
  await button("Discuss this step").click();
  assert(await field.evaluate((e) => document.activeElement === e));
  await page.setViewportSize({ width: 1280, height: 800 });
  await field.fill("unsent private thought");
  await button("Conversation").click();
  await page.getByLabel("Assistant scope").selectOption(other);
  const second = page.getByRole("region", { name: "Assistant for " + other });
  await second.waitFor();
  assert.equal(
    await second.getByLabel("Message", { exact: true }).inputValue(),
    "",
  );
  assert.doesNotMatch(await second.innerText(), /wait|Settle|Exclude bob/);
  assert.equal(
    (await snapshot()).projects.find((p) => p.repo === other).workflow,
    0,
  );
  assert.ok(requests.every((payload) => assistantData(payload).scope === repo));
  assert.doesNotMatch(
    JSON.stringify(requests),
    /unsent private thought|org\/analytics|Evet, uygula|Step · Settle/,
  );
  assert.deepEqual(errors, []);
});

test("P22D · keep suggestions across navigation, cancel late responses and recover from conflicts", async (t) => {
  const api = await assistantServer(t);
  const { call, origin, cookie, admin2, suggest, requests, responses } = api;
  const repo = "org/ledger",
    other = "org/identity";
  for (const name of [repo, other]) await call("projects", { repo: name });
  // This project stays manual. Its first workflow starts nothing.
  await call("policy", { repo, watch: false });
  const browser = await chromium.launch();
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
  const btn = (name) => page.getByRole("button", { name, exact: true });
  const msg = page.getByLabel("Message", { exact: true });
  const review = btn("Save workflow");
  const draft = page.getByRole("region", {
    name: "Workflow draft for " + repo,
  });
  const proposal = {
    kind: "workflow",
    flow: {
      entry: "timer",
      steps: [{ id: "timer", type: "wait", name: "Pause", delayMinutes: 4 }],
    },
  };
  suggest("Add a timer", proposal);
  const send = async (message) => {
    await msg.fill(message);
    await btn("Send").click();
  };
  await page.goto(origin + "/#/projects/org%2Fledger/workflow");
  await send("Add a timer");
  await review.waitFor();
  await page.getByLabel("Assistant scope").selectOption(other);
  await page.getByRole("region", { name: "Assistant for " + other }).waitFor();
  assert.equal(await review.count(), 0);
  await page.getByLabel("Assistant scope").selectOption(repo);
  await review.waitFor();
  await page.reload();
  await review.waitFor();
  await btn("Conversation").click();
  await page.getByText("Your previous suggestion is still here.").waitFor();
  assert.equal(requests.length, 1);
  let release, seen;
  const started = new Promise((resolve) => (seen = resolve));
  responses.set(
    "One hour",
    () =>
      new Promise((resolve) => {
        seen();
        release = () =>
          resolve({
            reply: "Use one hour",
            action: { kind: "revise", fields: { delayMinutes: 60 } },
          });
      }),
  );
  await send("One hour");
  await started;
  await btn("Stop").click();
  await review.waitFor();
  release();
  await draft.getByText("Wait 4 min").waitFor();
  assert.equal(await draft.getByText("Wait 60 min").count(), 0);
  await call(
    "projects",
    { repo, revision: 1, excluded: ["dev0"] },
    204,
    admin2,
  );
  await review.click();
  await page
    .getByRole("alert")
    .filter({ hasText: /Settings changed/ })
    .waitFor();
  assert.equal(await review.count(), 0);
  assert.equal(
    (await api.snapshot()).projects.find((p) => p.repo === repo).workflow,
    0,
  );
  await send("Add a timer");
  await review.waitFor();
  await call(
    "projects",
    { repo, revision: 2, excluded: ["dev1"] },
    204,
    admin2,
  );
  await send("One more minute");
  await page
    .getByRole("alert")
    .filter({ hasText: /suggestion expired/ })
    .waitFor();
  await review.waitFor({ state: "detached" });
  assert.equal(await msg.inputValue(), "One more minute");
  await send("Add a timer");
  await review.waitFor();
  // The server completes the turn, but its response is still in transit.
  suggest("Let it wait six minutes", {
    kind: "revise",
    fields: { delayMinutes: 6 },
  });
  let delivered, resume;
  const arrived = new Promise((resolve) => (delivered = resolve));
  const held = new Promise((resolve) => (resume = resolve));
  await page.route(
    "**/assistant",
    async (route) => {
      const response = await route.fetch();
      delivered(response.status());
      await held;
      await route.fulfill({ response }).catch(() => {});
    },
    { times: 1 },
  );
  await send("Let it wait six minutes");
  assert.equal(await arrived, 200);
  await btn("Stop").click();
  await page.getByText(/finished before it could be stopped/).waitFor();
  resume();
  await draft.getByText("Wait 6 min").waitFor();
  // Commit succeeds, but no HTTP reply reaches the browser.
  let saved;
  await page.route(
    "**/changes/apply",
    async (route) => {
      const response = await route.fetch();
      saved = response.status();
      await route.abort("failed");
    },
    { times: 1 },
  );
  await review.click();
  await page
    .getByRole("alert")
    .filter({ hasText: /Could not confirm the change/ })
    .waitFor();
  assert.equal(saved, 204);
  await page.getByText(/v1 · Automation off/).waitFor();
  await msg.fill("Multi");
  await btn("Send").waitFor();
  await page.waitForFunction(
    () => !document.querySelector(".paBox button")?.disabled,
  );
  assert.equal(await review.count(), 0);
  assert.equal(
    (await api.snapshot()).projects.find((p) => p.repo === repo).workflow,
    1,
  );
  await msg.fill("Multi\nline");
  await msg.press("Enter");
  assert.match(await msg.inputValue(), /\n$/);
  assert.deepEqual(errors, []);
});

test("Workflow map · separate triggers, live attempts and assistant-only changes", async (t) => {
  const api = await assistantServer(t);
  const repo = await makeWorkflowExample(api);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1240, height: 820 },
  });
  const [name, value] = api.cookie.split("=");
  await page
    .context()
    .addCookies([
      { url: api.origin, name, value, httpOnly: true, sameSite: "Strict" },
    ]);
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  page.setDefaultTimeout(7500);
  await page.goto(
    api.origin + "/#/projects/" + encodeURIComponent(repo) + "/workflow",
  );
  const canvas = page.locator(".wfMap");
  const opened = canvas.getByRole("region", { name: "Pull request opened" });
  const merged = canvas.getByRole("region", { name: "Merged to development" });
  await opened.getByText("PR Reviewer").waitFor();
  await merged.getByText("Environment Verifier").waitFor();
  await page.screenshot({ path: "target/workflow-map.png" });
  // What each agent is told about GitHub. Hovering explains it.
  const told = () => opened.locator(".line-tools .hub").allTextContents();
  // The chip names the branch that this trigger's draft PR goes into.
  assert.deepEqual(await told(), [
    "Posts nothing",
    "Draft PR → PR's own branch",
  ]);
  // Each agent's card names the branch that it works on. A step that can
  // follow a coding step goes on with what that step pushed.
  const on = (lane) => lane.locator(".line-tools .branch");
  assert.deepEqual(await on(opened).allTextContents(), [
    "On PR's own branch",
    "On PR's own branch",
  ]);
  assert.equal(
    await on(opened).first().getAttribute("title"),
    "It works on a copy of the PR's own branch, then the draft PR's branch once a coding step has pushed.",
  );
  assert.deepEqual(await on(merged).allTextContents(), ["On development"]);
  assert.equal(
    await on(merged).getAttribute("title"),
    "It works on a copy of development.",
  );
  const draft = opened.getByText("Draft PR");
  assert.match(
    await draft.getAttribute("title"),
    /open one draft pull request to the PR's own branch, where the work started\..* A test of the step .* dry run/,
  );
  assert.match(
    await opened.getByText("Posts nothing").getAttribute("title"),
    /^The agent is told to publish nothing/,
  );
  // The explanation comes soon after the pointer rests on the chip. The
  // browser's own slow one stays away while it shows.
  await draft.hover();
  const hint = page.getByRole("tooltip");
  await hint.waitFor({ timeout: 2000 });
  assert.match(await hint.textContent(), /open one draft pull request/);
  assert.equal(await draft.getAttribute("title"), null);
  await page.mouse.move(0, 0);
  await hint.waitFor({ state: "hidden" });
  assert.match(
    await draft.getAttribute("title"),
    /open one draft pull request/,
  );
  assert.equal(
    await page.getByRole("log", { name: "Conversation" }).count(),
    0,
  );
  assert.equal(await opened.locator(".line-card").count(), 2);
  assert.equal(await merged.locator(".line-card").count(), 1);
  assert.equal(
    await canvas
      .locator(".line-word")
      .allTextContents()
      .then((x) => x.join(",")),
    "No,No",
  );
  await opened.getByText("10 changes").waitFor();
  await opened.getByText("7 passed").waitFor();
  await opened.getByText("1 retrying").waitFor();
  // A running PR links to GitHub, and its card stays closed.
  const pull = opened.getByRole("link", { name: "PR #88 · Attempt 2" });
  assert.match(
    await pull.getAttribute("href"),
    /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/88$/,
  );
  await page
    .context()
    .route("https://github.com/**", (r) => r.fulfill({ body: "ok" }));
  const [tab] = await Promise.all([page.waitForEvent("popup"), pull.click()]);
  await tab.close();
  assert.equal(await canvas.locator(".line-card.selected").count(), 0);
  await merged.getByText("6 changes").waitFor();
  await merged.getByText("5 passed").waitFor();
  await canvas.getByText("2 running", { exact: true }).waitFor();
  // A light goes round every card where work goes on, and round no other.
  const lit = canvas.locator(".line-card.shines");
  assert.deepEqual(
    await canvas
      .locator(".line-card:has(.live-dot)")
      .evaluateAll((all) => all.map((e) => e.matches(".shines"))),
    await lit.evaluateAll((all) => all.map(() => true)),
  );
  assert((await lit.count()) > 0);
  await page.screenshot({ path: "target/workflow-lit.png" });
  // A test started by hand is named as one and stays out of the counts.
  assert.deepEqual(await opened.getByText(/PR #14|PR #15/).allTextContents(), [
    "Test · PR #14 · Working",
  ]);
  assert.equal(await opened.getByText("Run Commands").count(), 0);
  const event = await opened.locator(".line-event").boundingBox();
  const [first, second] = await Promise.all(
    [0, 1].map((n) => opened.locator(".line-card").nth(n).boundingBox()),
  );
  assert.equal(event.width, 196);
  assert.equal(first.width, 224);
  assert.equal(first.x - event.x - event.width, 49);
  assert.equal(second.x - first.x - first.width, 88);
  assert.equal(first.y, second.y);
  const toggle = canvas.locator("summary").first();
  await toggle.click();
  assert(!(await opened.isVisible()));
  assert(await merged.isVisible());
  await toggle.click();
  await page.setViewportSize({ width: 390, height: 800 });
  await page.screenshot({ path: "target/workflow-map-390.png" });
  const narrow = await opened.locator(".line-card").first().boundingBox();
  assert(narrow.x + narrow.width <= 390);
  assert(await canvas.evaluate((e) => e.scrollWidth > e.clientWidth));
  // Dragging from anywhere moves the whole board, and opens nothing.
  const reset = () =>
    canvas.evaluate((e) => {
      e.scrollLeft = 0;
      e.closest(".body").scrollTop = 0;
      scrollTo(0, 0);
    });
  const drag = async (target, position) => {
    await reset();
    const box = await target.boundingBox();
    const x = box.x + position.x;
    const y = box.y + position.y;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 60, y - 30, { steps: 4 });
    await page.mouse.up();
    await page.mouse.move(x - 90, y);
    const after = await target.boundingBox();
    return [box.x - after.x, box.y - after.y].map(Math.round);
  };
  for (const [target, position] of [
    [opened.locator(".line-card").first(), { x: 100, y: 30 }],
    [opened.locator(".line-event"), { x: 80, y: 20 }],
    [canvas.locator("summary").first(), { x: 80, y: 20 }],
    [merged, { x: 200, y: 4 }],
  ])
    assert.deepEqual(await drag(target, position), [60, 30]);
  await page.screenshot({ path: "target/workflow-map-dragged.png" });
  assert(await opened.isVisible());
  assert.equal(await canvas.locator(".line-card.selected").count(), 0);
  await reset();
  assert(
    await page.locator(".wf").evaluate((e) => e.scrollWidth === e.clientWidth),
  );
  const row = (group, label) =>
    group
      .locator("dt", { hasText: label })
      .locator("xpath=following-sibling::dd[1]");
  // A reviewing agent's details say which branch it works on.
  const review = opened.getByRole("button", {
    name: "Step 1: Is the code good?",
  });
  await review.click();
  assert.equal(
    await row(
      page.getByRole("group", { name: "Step 1 details" }),
      "Works on",
    ).textContent(),
    "The PR's own branch, then the draft PR's branch once a coding step has pushed",
  );
  await review.click();
  await opened.getByRole("button", { name: "Step 2: Fix it" }).click();
  const info = page.getByRole("group", { name: "Step 2 details" });
  await info.getByText("Address the reported defect.").first().waitFor();
  // Neither branch is set. The details still say which ones they are: the
  // branch of a pull request differs with each pull request.
  const fact = (label) => row(info, label);
  assert.equal(await fact("Starts from").textContent(), "The PR's own branch");
  assert.equal(
    await fact("Pushes to").textContent(),
    "A new branch, with a draft PR into the PR's own branch",
  );
  await info.getByRole("button", { name: "Discuss this step" }).click();
  await page.getByText("Step · Fix it · v1").waitFor();
  await opened.getByText("No → Fix it ×2, then End").waitFor();
  await opened.getByText("No · End", { exact: true }).waitFor();

  // A change of the workflow leaves its work on the cards.
  const edited = JSON.parse((await api.snapshot()).projects[0].graph);
  edited.steps.find((s) => s.id === "fix").instructions = "Fix the defect.";
  await api.call("workflows", { repo, version: 1, flow: edited });
  await page.getByText("v2 · Automation off").waitFor();
  await opened.getByText("7 passed").waitFor();
  await opened.getByRole("link", { name: "PR #88 · Attempt 2" }).waitFor();
  await merged.getByText("5 passed").waitFor();
  await info.getByRole("button", { name: /^Run #\d+ · v1 · / }).waitFor();
  assert.equal(await canvas.locator(".wfRemoved").count(), 0);

  // Both entry points share a step. An ordinary join and a retry each
  // point back to a card that was already drawn.
  api.sql("UPDATE runs SET state='Trial ready' WHERE number=91");
  await api.call("workflows", {
    repo,
    version: 2,
    flow: {
      entry: "gate",
      merged: [{ entry: "timer", branch: "qa" }],
      steps: [
        {
          type: "approval",
          id: "gate",
          name: "Ready?",
          instructions: "Proceed?",
          yes: "timer",
          no: "timer",
        },
        {
          type: "wait",
          id: "timer",
          name: "Pause",
          delayMinutes: 4,
          yes: "checks",
        },
        {
          type: "command",
          instructions: "npm test",
          id: "checks",
          name: "Verify",
          retry: { target: "timer", limit: 3 },
          labels: { yes: "Passed", no: "Failed" },
        },
      ],
    },
  });
  await page.getByText("v3 · Automation off").waitFor();
  // Work at a step without a card is still listed.
  const prior = canvas.locator(".wfRemoved");
  await prior.getByText(/^\d active runs at steps that were removed/).click();
  await prior
    .getByRole("button", { name: /PR #91.*Needs your review/ })
    .waitFor();
  await prior.getByRole("button", { name: /PR #88.*Working/ }).waitFor();
  assert.equal(await opened.locator(".line-card").count(), 3);
  assert.equal(
    await opened.getByRole("button", { name: "Go to Pause" }).count(),
    2,
  );
  const qa = canvas.getByRole("region", { name: "Merged to qa" });
  assert.equal(await qa.locator(".line-card").count(), 2);
  await qa.getByText("Failed → Pause ×3, then End").waitFor();
  await qa.getByText("Passed · End", { exact: true }).waitFor();
  await qa.getByText("npm test", { exact: true }).waitFor();
  await opened.getByText("Approved", { exact: true }).waitFor();
  // A longer word gets the room it needs and never covers a card.
  for (const lane of [opened, qa])
    for (const word of await lane.locator(".line-word").all()) {
      const box = await word.boundingBox();
      const next = await word
        .locator(
          "xpath=following-sibling::ul[1]//*[contains(@class,'line-main')]",
        )
        .first()
        .boundingBox();
      assert(box.x + box.width + 15 <= next.x);
      assert(await word.evaluate((e) => e.scrollWidth <= e.clientWidth));
    }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.screenshot({ path: "target/workflow-answers.png" });
  await page.setViewportSize({ width: 390, height: 720 });
  await qa.getByRole("button", { name: "Go to Pause" }).click();
  const pause = qa.getByRole("button", { name: "Step 2: Pause" });
  assert(await pause.evaluate((e) => document.activeElement === e));
  assert.equal(await pause.getAttribute("aria-expanded"), "true");
  assert.equal(
    await opened
      .getByRole("button", { name: "Step 2: Pause" })
      .getAttribute("aria-expanded"),
    "false",
  );
  assert.deepEqual(errors, []);
});

test("Workflow · a step shows how and where its agent runs", async (t) => {
  const api = await assistantServer(t);
  const repo = await makeWorkflowExample(api);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1240, height: 820 },
  });
  const [name, value] = api.cookie.split("=");
  await page
    .context()
    .addCookies([
      { url: api.origin, name, value, httpOnly: true, sameSite: "Strict" },
    ]);
  page.setDefaultTimeout(7500);
  await page.goto(
    api.origin + "/#/projects/" + encodeURIComponent(repo) + "/workflow",
  );
  await page.locator(".line-card", { hasText: "PR Reviewer" }).click();
  await page.locator("summary", { hasText: "Where it runs" }).click();
  const row = page.locator("dl > div", {
    has: page.locator("dt", { hasText: /^Runs on$/ }),
  });
  // An earlier program does not say how it runs jobs.
  await row.getByText("Desk", { exact: true }).waitFor();
  // The dashboard shows what the computer says, whatever it is.
  api.computer.place = { way: "Some other way", folder: "/jobs/here" };
  api.computer.disconnect();
  await row
    .getByText("Desk · Some other way · /jobs/here", { exact: true })
    .waitFor();
  await page.screenshot({ path: "target/workflow-runs-on.png" });
});

test("Workflow · a step's details start with what it does, and long tasks open on request", async (t) => {
  const api = await assistantServer(t);
  const repo = await makeWorkflowExample(api);
  const flow = JSON.parse((await api.snapshot()).projects[0].graph);
  const at = (id) => flow.steps.find((s) => s.id === id);
  Object.assign(at("review"), {
    instructions:
      "Run the tests that the change affects.\n\n" +
      Array.from(
        { length: 9 },
        (_, n) => `${n + 1}. Run \`make test-${n + 1}\` and read what it says.`,
      ).join("\n") +
      "\n\nReport the last line.",
    criteria: "Every affected test ran and passed.",
    outputs: { failedTests: "number" },
  });
  await api.call("workflows", { repo, version: 1, flow });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1240, height: 820 },
  });
  const [name, value] = api.cookie.split("=");
  await page
    .context()
    .addCookies([
      { url: api.origin, name, value, httpOnly: true, sameSite: "Strict" },
    ]);
  page.setDefaultTimeout(7500);
  await page.goto(
    api.origin + "/#/projects/" + encodeURIComponent(repo) + "/workflow",
  );
  await page.locator(".line-card", { hasText: "PR Reviewer" }).click();
  const review = page.getByRole("group", { name: "Step 1 details" });
  const top = async (l) => (await l.boundingBox()).y;
  const label = (text) => review.locator("dt", { hasText: text });
  assert((await top(label("when"))) < (await top(label("Task"))));
  assert((await top(label("Task"))) < (await top(label("Outputs"))));
  await review.getByText("failedTests · number").waitFor();
  assert.equal(await review.locator(".sdTask li code").count(), 9);
  // The long task is cut until someone asks for all of it.
  const task = review.locator(".sdTask");
  const height = async () => (await task.boundingBox()).height;
  const short = await height();
  await page.screenshot({ path: "target/step-details.png" });
  await review.getByRole("button", { name: "Show full task" }).click();
  assert((await height()) > short * 1.5);
  await review.getByRole("button", { name: "Show less" }).click();
  assert.equal(await height(), short);
  // Settings wait behind a line that already says the essential.
  const access = review.locator("details", { hasText: "Access" });
  assert.equal(await access.evaluate((e) => e.open), false);
  await access
    .locator("summary")
    .getByText("Cannot post PR comments.")
    .waitFor();
  // A short task needs no button, and another step's result is an input.
  await page.locator(".line-card", { hasText: "Code Fixer" }).click();
  const fix = page.getByRole("group", { name: "Step 2 details" });
  await fix
    .locator("dl > div", { has: page.locator("dt", { hasText: "Inputs" }) })
    .getByText("Is the code good?")
    .waitFor();
  assert.equal(
    await fix.getByRole("button", { name: "Show full task" }).count(),
    0,
  );
});
