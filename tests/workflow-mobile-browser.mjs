import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import { assistantServer } from "./assistant-fixture.mjs";
import { makeWorkflowExample } from "./workflow-map-fixture.mjs";

const inView = (element) =>
  element.evaluate(async (el) => {
    await new Promise(requestAnimationFrame);
    const box = el.getBoundingClientRect();
    return el.contains(
      document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
    );
  });

test("Workflow · tapping a step brings its details into view on touch screens", async (t) => {
  const api = await assistantServer(t);
  const repo = await makeWorkflowExample(api);
  const flow = JSON.parse((await api.snapshot()).projects[0].graph);
  flow.merged = ["development", "staging", "release", "production"].map(
    (branch) => ({ branch, entry: "deployed" }),
  );
  await api.call("workflows", { repo, version: 1, flow });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const [name, value] = api.cookie.split("=");
  for (const viewport of [
    { width: 390, height: 720 },
    { width: 768, height: 1024 },
  ]) {
    const page = await browser.newPage({
      viewport,
      hasTouch: true,
      isMobile: true,
    });
    page.setDefaultTimeout(7500);
    await page
      .context()
      .addCookies([
        { url: api.origin, name, value, httpOnly: true, sameSite: "Strict" },
      ]);
    await page.goto(
      api.origin + "/#/projects/" + encodeURIComponent(repo) + "/workflow",
    );
    for (const [title, taskText, target] of [
      [
        "Is the code good?",
        "Check the patch for incorrect behavior.",
        page.getByRole("button", { name: "Step 1: Is the code good?" }),
      ],
      [
        "Check deployment risks",
        "Look for risks in the merged change.",
        page.locator(".line-card").getByText("Environment Verifier").first(),
      ],
    ]) {
      await target.tap();
      const details = page.getByRole("region", { name: "Selected step" });
      const task = details.getByText(taskText);
      const close = details.getByRole("button", { name: "Close details" });
      await task.waitFor();
      // A rendered panel below the viewport, or under the Assistant, is not
      // enough: its contents must be readable immediately after tapping.
      for (const element of [
        details.getByRole("heading", { name: title }),
        task,
        close,
      ])
        assert.ok(
          await inView(element),
          `The selected step's details must be in view at ${viewport.width}px`,
        );
      await close.tap();
      await details.waitFor({ state: "detached" });
      await page.evaluate(() => new Promise(requestAnimationFrame));
      assert.equal(
        await page.locator('.line-title[aria-expanded="true"]').count(),
        0,
      );
      assert.ok(
        await inView(page.locator(".line-title:focus")),
        `Closing the details of ${title} must return to its card at ${viewport.width}px`,
      );
      assert.equal(
        await page.locator(".line-title:focus").textContent(),
        title,
      );
    }
    await page.close();
  }
});

test("Workflow · another step's details start at the top after reading a long task", async (t) => {
  const api = await assistantServer(t);
  const repo = await makeWorkflowExample(api);
  const flow = JSON.parse((await api.snapshot()).projects[0].graph);
  flow.steps[0].instructions = Array.from(
    { length: 60 },
    (_, i) => `Review item ${i + 1} carefully.`,
  ).join("\n\n");
  for (const step of flow.steps.filter((step) =>
    ["read", "write"].includes(step.type),
  ))
    step.criteria = Array.from(
      { length: 40 },
      (_, i) => `Requirement ${i + 1} is met.`,
    ).join("\n");
  await api.call("workflows", { repo, version: 1, flow });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1240, height: 820 },
  });
  page.setDefaultTimeout(7500);
  const [name, value] = api.cookie.split("=");
  await page.context().addCookies([{ url: api.origin, name, value }]);
  await page.goto(
    api.origin + "/#/projects/" + encodeURIComponent(repo) + "/workflow",
  );
  await page.getByRole("button", { name: "Step 1: Is the code good?" }).click();
  const details = page.getByRole("region", { name: "Selected step" });
  await details.getByRole("button", { name: "Show full task" }).click();
  assert.ok(
    await page.locator(".wfSideIn").evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      return el.scrollTop > 0;
    }),
  );
  await page.getByRole("button", { name: "Step 2: Fix it" }).click();
  assert.ok(
    await inView(details.getByRole("heading", { name: "Fix it", exact: true })),
    "A new selection must show the start of its details",
  );
});

test("Workflow · inspecting a draft step makes room by closing the mobile conversation", async (t) => {
  const api = await assistantServer(t);
  const repo = await makeWorkflowExample(api);
  const flow = {
    entry: "review",
    merged: [{ entry: "deployed", branch: "development" }],
    steps: [
      {
        id: "review",
        name: "Is the code good?",
        type: "read",
        actor: "PR Reviewer",
        instructions: "Read the proposed task.",
      },
      {
        id: "deployed",
        name: "Check deployment risks",
        type: "read",
        actor: "Environment Verifier",
        instructions: "Look for risks in the merged change.",
      },
    ],
  };
  api.suggest("Revise the review task", { kind: "workflow", flow });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 390, height: 720 },
    isMobile: true,
    hasTouch: true,
  });
  page.setDefaultTimeout(7500);
  const [name, value] = api.cookie.split("=");
  await page.context().addCookies([{ url: api.origin, name, value }]);
  await page.goto(
    api.origin + "/#/projects/" + encodeURIComponent(repo) + "/workflow",
  );
  await page
    .getByLabel("Message", { exact: true })
    .fill("Revise the review task");
  const received = page.waitForResponse(
    (response) =>
      response.url().endsWith("/assistant") &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Send", exact: true }).tap();
  const response = await received;
  assert.equal(response.status(), 200, await response.text());
  assert.ok((await response.json()).preview, await response.text());
  const draft = page.locator(".wfDraft");
  await draft.waitFor();
  const card = draft.getByRole("button", { name: "Step 1: Is the code good?" });
  // Scroll the card above the open conversation, as a swipe would.
  await card.evaluate((el) =>
    el.parentElement.scrollIntoView({ block: "start", inline: "nearest" }),
  );
  await card.tap();
  const details = draft.getByRole("region", { name: "Selected step" });
  await page
    .getByRole("button", { name: "Close assistant" })
    .waitFor({ state: "hidden" });
  assert.ok(await inView(details.getByText("Read the proposed task.")));
  assert.ok(
    await inView(details.getByRole("button", { name: "Close details" })),
  );
  await page.getByRole("button", { name: "Conversation", exact: true }).tap();
  await page.getByRole("button", { name: "Close assistant" }).waitFor();
  await page
    .getByRole("log")
    .getByText("Revise the review task", { exact: true })
    .waitFor();
  assert.equal((await api.snapshot()).projects[0].workflow, 1);
});
