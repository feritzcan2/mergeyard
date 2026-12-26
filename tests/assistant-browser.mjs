import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { assistantServer } from "./assistant-fixture.mjs";

async function start(t, path, prepare) {
  const api = await assistantServer(t);
  await prepare(api);
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1380, height: 875 },
  });
  const [name, value] = api.cookie.split("=");
  await page
    .context()
    .addCookies([
      { url: api.origin, name, value, httpOnly: true, sameSite: "Strict" },
    ]);
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  t.after(() => assert.deepEqual(errors, []));
  page.setDefaultTimeout(7500);
  await page.goto(api.origin + "/#/" + path);
  const btn = (name) => page.getByRole("button", { name, exact: true });
  const panel = page.locator(".assistant");
  const send = async (message) => {
    const field = panel.getByLabel("Message", { exact: true });
    const received = page.waitForResponse(
      (r) => r.request().method() === "POST" && r.url().endsWith("/assistant"),
    );
    await field.fill(message);
    await field.press("Enter");
    const result = await received;
    assert.equal(result.status(), 200, await result.text());
    await panel.getByText("Working…").waitFor({ state: "hidden" });
    return await result.json();
  };
  return { ...api, btn, page, panel, send };
}

test("P24A · inspect a proposed branch, discuss it and compare without any live run", async (t) => {
  const repo = "org/payments";
  const api = await start(t, "projects/org%2Fpayments/workflow", (a) =>
    a.call("projects", { repo }),
  );
  const { page, btn, panel, send, suggest, responses, snapshot } = api;
  const initial =
    "Bir PR açılınca kararı bekle, sorun varsa 15 dakika bekleyip tekrar sor";
  suggest(
    initial,
    {
      kind: "workflow",
      flow: {
        entry: "gate",
        steps: [
          {
            id: "gate",
            name: "Ready for staging?",
            agent: "approval",
            instructions: "Is the new version ready?",
            retry: { target: "later", limit: 2 },
          },
          {
            id: "later",
            name: "Cool down",
            agent: "wait",
            delayMinutes: 15,
            yes: "gate",
          },
        ],
      },
    },
    "Hayır yanıtında 15 dakika sonra yeniden sorulacak. En fazla iki kez deneyecek.",
  );
  await send(initial);
  const draft = page.getByRole("region", {
    name: "Workflow draft for " + repo,
  });
  await draft.waitFor();
  const pick = (name) =>
    draft
      .getByRole("button", { name: new RegExp("^Step [0-9]+: " + name) })
      .click();
  await pick("Cool down");
  await draft.getByText("15 minutes", { exact: true }).waitFor();
  await btn("Discuss this step").click();
  await panel.getByText(/Cool down · Draft/).waitFor();
  const edit = "Bu süreyi 8 dakikaya düşür, onayda çalışan bir derleme ekle";
  responses.set(edit, {
    reply: "Bekleme 8 dakika olacak ve onay sonrasında derleme başlayacak.",
    actions: [
      { kind: "step", name: "@selected", fields: { delayMinutes: 8 } },
      {
        kind: "addStep",
        after: "gate",
        branch: "yes",
        step: {
          agent: "command",
          id: "build",
          name: "Compile",
          instructions: "dotnet build",
        },
      },
    ],
  });
  await send(edit);
  await draft.getByText("Compile", { exact: true }).first().waitFor();
  await page.screenshot({ path: "target/draft-desktop.png" });
  await btn("Saved").click();
  await btn("Draft").click();
  await draft.waitFor();
  await pick("Cool down");
  await draft.getByText("8 minutes", { exact: true }).waitFor();
  assert.equal((await snapshot()).projects[0].workflow, 0);
  await page.setViewportSize({ width: 390, height: 785 });
  await btn("View draft").click();
  await panel.waitFor({ state: "hidden" });
  await page.screenshot({ path: "target/draft-mobile.png" });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  );
  await btn("Continue conversation").click();
  await btn("Review change").click();
  const modal = page.getByRole("dialog", { name: "Review assistant change" });
  await modal.getByRole("checkbox").check();
  await btn("Apply changes").click();
  await modal.waitFor({ state: "hidden" });
  await draft.waitFor({ state: "hidden" });
  const saved = await snapshot();
  assert.equal(saved.projects[0].workflow, 1);
  assert.equal(saved.runs.length, 0);
  assert.equal(JSON.parse(saved.projects[0].graph).steps.length, 3);
});

test("P24B · the map, review and saved workflow show the exact criteria and shared branches", async (t) => {
  const repo = "org/checkout";
  const { page, btn, send, suggest, snapshot } = await start(
    t,
    "projects/org%2Fcheckout/workflow",
    (a) => a.call("projects", { repo }),
  );
  const message =
    "src/ değiştiğinde veya backend etiketi varsa onay bekle. Diğer değişikliklerde kısa bir süre bekleyip aynı onaya git.";
  suggest(message, {
    kind: "workflow",
    flow: {
      entry: "check",
      steps: [
        {
          id: "check",
          name: "Backend change?",
          agent: "condition",
          condition: {
            mode: "any",
            rules: [
              { field: "path", op: "startsWith", value: "src/" },
              { field: "label", op: "equals", value: "backend" },
            ],
          },
          yes: "review",
          no: "delay",
        },
        {
          id: "delay",
          name: "Wait",
          agent: "wait",
          delayMinutes: 5,
          yes: "review",
        },
        {
          id: "review",
          name: "Proceed?",
          agent: "approval",
          instructions: "Approve this change?",
        },
      ],
    },
  });
  await send(message);
  const draft = page.getByRole("region", {
    name: "Workflow draft for " + repo,
  });
  await draft.getByRole("button", { name: "Step 1: Backend change?" }).click();
  const expectRules = async (parent) => {
    await parent.getByText('Any changed path starts with "src/"').waitFor();
    await parent.getByText('Any label equals "backend"').waitFor();
  };
  await expectRules(draft);
  await page.screenshot({ path: "target/conditions-draft.png" });
  await btn("Review change").click();
  const modal = page.getByRole("dialog", { name: "Review assistant change" });
  await expectRules(modal);
  assert(await btn("Apply changes").isDisabled());
  await modal.getByRole("checkbox").check();
  assert.equal((await snapshot()).projects[0].workflow, 0);
  await btn("Apply changes").click();
  await modal.waitFor({ state: "hidden" });
  await draft.waitFor({ state: "hidden" });
  await btn("Step 1: Backend change?").click();
  await expectRules(page);
  assert.equal((await snapshot()).runs.length, 0);
});

test("P24B · PR and two branch lanes keep selection and review destinations independent", async (t) => {
  const repo = "org/store";
  const { page, btn, send, suggest, snapshot } = await start(
    t,
    "projects/org%2Fstore/workflow",
    (a) => a.call("projects", { repo }),
  );
  const message =
    "PR açılınca inceleme bekle. Development ve master üzerine merge olunca ortam onayı sor.";
  const flow = {
    entry: "verify",
    merged: [
      { branch: "development", entry: "shared" },
      { branch: "master", entry: "shared" },
    ],
    steps: [
      {
        id: "verify",
        name: "Ready for review?",
        agent: "approval",
        instructions: "Approve review?",
      },
      {
        id: "shared",
        name: "Release verified?",
        agent: "approval",
        instructions: "Was the deployment verified?",
      },
    ],
  };
  suggest(
    message,
    { kind: "workflow", flow },
    "İki hedef dal aynı kontrolü paylaşacak.",
  );
  await send(message);
  const lane = (branch) =>
    page.getByRole("region", { name: "Merged to " + branch, exact: true });
  await lane("master").waitFor();
  const cards = page.getByRole("button", { name: "Step 2: Release verified?" });
  const ids = await cards.evaluateAll((items) => items.map((item) => item.id));
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
  await cards.nth(1).click();
  assert.equal(await cards.nth(0).getAttribute("aria-expanded"), "false");
  assert.equal(await cards.nth(1).getAttribute("aria-expanded"), "true");
  await btn("Discuss this step").click();
  await page
    .getByRole("group", { name: "Local context" })
    .getByText("Merged into master")
    .waitFor();
  await page.screenshot({ path: "target/trigger-lanes.png" });
  await btn("Review change").click();
  const modal = page.getByRole("dialog", { name: "Review assistant change" });
  for (const branch of ["development", "master"])
    await modal
      .getByText("After merge · " + branch + " → Release verified?", {
        exact: true,
      })
      .waitFor();
  await modal.getByRole("checkbox").check();
  await btn("Apply changes").click();
  await modal.waitFor({ state: "hidden" });
  await page.reload();
  await page.setViewportSize({ width: 390, height: 825 });
  for (const branch of ["development", "master"]) await lane(branch).waitFor();
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  );
  assert.equal(
    JSON.parse((await snapshot()).projects[0].graph).merged.length,
    2,
  );
});

test("P24C · a user can review dependent changes one by one, reload the draft and discard the last operation", async (t) => {
  const repo = "org/sequence";
  const { page, btn, panel, send, responses, snapshot, requests } = await start(
    t,
    "projects/org%2Fsequence/workflow",
    (a) => a.call("projects", { repo }),
  );
  const message =
    "Create the API reviewer, use it for the first check and start watching PRs.";
  responses.set(message, {
    reply:
      "First review the shared agent. Then review the new workflow and monitoring.",
    actions: [
      {
        kind: "agent",
        mode: "create",
        name: "API reviewer",
        fields: { expertise: "Assess backwards compatibility." },
      },
      {
        kind: "workflow",
        flow: {
          entry: "check",
          steps: [
            {
              id: "check",
              name: "Contract changes",
              agent: "read",
              actor: "API reviewer",
              instructions: "Check public interfaces.",
            },
          ],
        },
      },
      {
        kind: "project",
        operation: { type: "automation", watch: true, publish: false },
      },
    ],
  });
  await send(message);
  const review = btn("Review change");
  await panel
    .getByText("Change 1 of 3 · Next · Workflow → Start monitoring")
    .waitFor();
  const modal = page.getByRole("dialog", { name: "Review assistant change" });
  const confirm = async () => {
    await modal.getByRole("checkbox").check();
    await btn("Apply changes").click();
    await modal.waitFor({ state: "hidden" });
  };
  await review.click();
  await modal.getByText(/Only this change will be applied/).waitFor();
  await confirm();
  await panel.getByText("Unsaved workflow · 1 step").waitFor();
  await page.reload();
  await panel.getByText("Change 2 of 3 · Next · Start monitoring").waitFor();
  await page.screenshot({ path: "target/assistant-sequence.png" });
  assert.equal((await snapshot()).projects[0].workflow, 0);
  await review.click();
  await confirm();
  await panel.getByText("Monitoring on · Publication off").waitFor();
  await btn("Discard").click();
  await review.waitFor({ state: "hidden" });
  assert.equal((await snapshot()).projects[0].workflow, 1);
  assert.equal((await snapshot()).runs.length, 0);
  assert.equal(requests.length, 1);
});

test("P24C · from an empty workspace create a project then refine and review it from another screen", async (t) => {
  const { btn, panel, page, send, responses, requests, snapshot, suggest } =
    await start(t, "runs", async () => {});
  const repo = "org/checkout";
  const request =
    "Create org/checkout with a two-minute wait after PRs arrive.";
  responses.set(request, {
    reply: "Review the repository, then the workflow.",
    actions: [
      { kind: "createProject", owner: "org", name: "checkout" },
      {
        kind: "workflow",
        flow: {
          entry: "timer",
          steps: [
            { id: "timer", agent: "wait", delayMinutes: 2, name: "Settle" },
          ],
        },
      },
    ],
  });
  await btn("Assistant").click();
  const scope = page.getByLabel("Assistant scope");
  await panel.waitFor();
  assert.equal(await scope.inputValue(), "@workspace");
  await send(request);
  await btn("Review change").click();
  const dialog = page.getByRole("dialog", { name: "Review assistant change" });
  await dialog.getByText(repo, { exact: true }).waitFor();
  assert.equal((await snapshot()).projects.length, 0);
  assert(await btn("Apply changes").isDisabled());
  await dialog.getByRole("checkbox").check();
  await btn("Apply changes").click();
  await dialog.waitFor({ state: "hidden" });
  await page
    .getByRole("region", { name: "Workflow draft for " + repo })
    .waitFor();
  assert.equal(await scope.inputValue(), repo);
  assert.equal((await snapshot()).projects[0].workflow, 0);
  await page
    .locator("aside")
    .getByRole("button", { name: "Health", exact: true })
    .click();
  await btn("Show on Workflow").waitFor();
  await page.locator("aside .draftDot").waitFor();
  suggest("Make that five minutes", {
    kind: "revise",
    fields: { delayMinutes: 5 },
  });
  await send("Make that five minutes");
  await page.screenshot({ path: "target/assistant-health.png" });
  await btn("Show on Workflow").click();
  const map = page.getByRole("region", { name: "Workflow draft for " + repo });
  await map.waitFor();
  await map.getByRole("button", { name: /^Step 1: Settle/ }).click();
  await map.getByText("5 minutes", { exact: true }).first().waitFor();
  await btn("Review change").click();
  if (await dialog.getByRole("checkbox").count())
    await dialog.getByRole("checkbox").check();
  await btn("Apply changes").click();
  await dialog.waitFor({ state: "hidden" });
  const data = await snapshot();
  assert.equal(JSON.parse(data.projects[0].graph).steps[0].delayMinutes, 5);
  assert.equal(data.runs.length, 0);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].messages.length, 1);
  assert.equal(requests[1].messages[0].content, "Make that five minutes");
  await page.locator("aside .draftDot").waitFor({ state: "detached" });
});

test("P24C · every screen opens the same scoped assistant, changing scope restores the correct pending draft even at 390px", async (t) => {
  const first = "org/ship",
    second = "org/inventory";
  const { btn, panel, page, send, suggest, requests } = await start(
    t,
    "projects",
    async (a) => {
      for (const repo of [first, second]) await a.call("projects", { repo });
    },
  );
  const sidebar = (name) =>
    page.locator("aside").getByRole("button", { name, exact: true });
  await btn("Assistant").click();
  const scope = page.getByLabel("Assistant scope");
  await scope.selectOption(first);
  suggest("Start with a wait", {
    kind: "workflow",
    flow: {
      entry: "timer",
      steps: [{ id: "timer", name: "Pause", agent: "wait", delayMinutes: 3 }],
    },
  });
  await send("Start with a wait");
  for (const name of [
    "Members",
    "Runs",
    "Problems",
    "Requests",
    "Connections",
    "Agents",
    "Health",
    "Projects",
  ]) {
    await sidebar(name).click();
    await btn("Show on Workflow").waitFor();
    assert.equal(await scope.inputValue(), first);
  }
  await scope.selectOption(second);
  await page.getByRole("region", { name: "Assistant for " + second }).waitFor();
  assert.equal(await btn("Review change").count(), 0);
  await page.setViewportSize({ width: 390, height: 780 });
  await scope.selectOption(first);
  await panel.getByText("Unsaved workflow · 1 step").waitFor();
  await page.screenshot({ path: "target/assistant-scope-390.png" });
  await btn("Show on Workflow").click();
  await panel.waitFor({ state: "hidden" });
  await page
    .getByRole("region", { name: "Workflow draft for " + first })
    .waitFor();
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  );
  assert.equal(requests.length, 1);
});

test("P24C · a lost project creation response still offers the next change without another model call", async (t) => {
  const { btn, panel, page, send, responses, requests, snapshot } = await start(
    t,
    "runs",
    async () => {},
  );
  const repo = "org/checkout";
  const message = "Create org/checkout then add a two-minute wait";
  responses.set(message, {
    reply: "Please review each change.",
    actions: [
      { kind: "createProject", owner: "org", name: "checkout" },
      {
        kind: "workflow",
        flow: {
          entry: "settle",
          steps: [
            { id: "settle", agent: "wait", delayMinutes: 2, name: "Settle" },
          ],
        },
      },
    ],
  });
  await btn("Assistant").click();
  await send(message);
  await btn("Review change").click();
  const dialog = page.getByRole("dialog", { name: "Review assistant change" });
  await dialog.getByRole("checkbox").check();
  await page.route(
    "**/api/v1/changes/apply",
    async (route) => {
      const applied = await route.fetch();
      assert.equal(applied.status(), 200);
      await route.abort("failed");
    },
    { times: 1 },
  );
  await btn("Apply changes").click();
  await panel.getByText(/Could not confirm the change/).waitFor();
  await btn("Continue in " + repo).click();
  await panel.getByText(/Unsaved workflow · 1 step.*Settle/).waitFor();
  await btn("Show on Workflow").click();
  await page
    .getByRole("region", { name: "Workflow draft for " + repo })
    .waitFor();
  assert.equal((await snapshot()).projects[0].workflow, 0);
  await btn("Review change").click();
  if (await dialog.getByRole("checkbox").count())
    await dialog.getByRole("checkbox").check();
  await btn("Apply changes").click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByLabel("Assistant scope").selectOption("@workspace");
  await panel.getByLabel("Message", { exact: true }).waitFor();
  await panel.getByText("Working…").waitFor({ state: "hidden" });
  assert.equal(await btn("Continue in " + repo).count(), 0);
  const state = await snapshot();
  assert.equal(state.projects.length, 1);
  assert.equal(state.projects[0].workflow, 1);
  assert.equal(state.runs.length, 0);
  assert.equal(requests.length, 1);
});

test("P24C · discuss an explicitly selected run and cancel it only through review", async (t) => {
  const { btn, panel, page, send, suggest, requests, sql } = await start(
    t,
    "runs/local/75",
    async (a) => {
      for (const repo of ["org/a", "org/b"]) await a.call("projects", { repo });
      a.sql(
        "INSERT INTO runs(id,repo,number,request,state,result) VALUES (75,'org/b',88,'r-75','Waiting','Recorded timeout'),(76,'org/a',55,'r-76','Waiting','secret-from-another-run-76')",
      );
    },
  );
  const selected = panel.getByRole("group", { name: "Local context" });
  await btn("Discuss this run").click();
  await selected.getByText("Run #75 · PR #88").waitFor();
  assert.equal(await panel.getByLabel("Assistant scope").inputValue(), "org/b");
  suggest("Bu iş neyi bekliyor?", { kind: "inspect", view: "run" });
  await send("Bu iş neyi bekliyor?");
  await panel.getByText(/Recorded timeout/).waitFor();
  assert.equal(await panel.getByText(/secret-from-another-run-76/).count(), 0);
  await page.setViewportSize({ width: 390, height: 780 });
  await page.screenshot({ path: "target/assistant-run-390.png" });
  await btn("Clear run").click();
  await selected.waitFor({ state: "detached" });
  await btn("Close assistant").click();
  await page.goto(page.url().split("#")[0] + "#/runs/local/75");
  await btn("Discuss this run").click();
  await selected.waitFor();
  suggest("Bu işi iptal et", {
    kind: "project",
    operation: { type: "cancelRun" },
  });
  await send("Bu işi iptal et");
  await btn("Review change").click();
  const dialog = page.getByRole("dialog", { name: "Review assistant change" });
  await dialog.getByText(/Cancel run #75 \(Waiting\)/).waitFor();
  assert.equal(sql("SELECT state FROM runs WHERE id=75"), "Waiting");
  assert.ok(await btn("Apply changes").isDisabled());
  await dialog.getByRole("checkbox").check();
  await btn("Apply changes").click();
  await dialog.waitFor({ state: "hidden" });
  await selected.waitFor({ state: "detached" });
  assert.equal(sql("SELECT state FROM runs WHERE id=75"), "Cancelled");
  assert.equal(sql("SELECT state FROM runs WHERE id=76"), "Waiting");
  assert.equal(requests.length, 2);
  assert.doesNotMatch(
    JSON.stringify(requests),
    /Recorded timeout|org\/b|r-75|secret-from-another-run-76/,
  );
});
