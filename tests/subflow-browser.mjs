import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { assistantServer } from "./assistant-fixture.mjs";
import { addAgent } from "./fixture.mjs";

test("Subflow review · inspecting the map never submits an approval", async (t) => {
  const api = await assistantServer(t);
  const repo = "org/payments";
  const name = "Release checks";
  await api.call("projects", { repo });
  await addAgent(api, api.cookie);
  const decision = {
    id: "final",
    agent: "approval",
    name: "Decision",
    instructions: "Approve release?",
  };
  async function save(message, action) {
    api.suggest(message, action);
    await api.apply((await api.ask(repo, message)).preview);
  }
  await save("Create shared checks", {
    kind: "subflow",
    mode: "create",
    name,
    flow: { entry: "final", steps: [decision] },
  });
  await save("Call the shared checks", {
    kind: "workflow",
    flow: { entry: "call", steps: [{ id: "call", subflow: name }] },
  });
  const request =
    "Check security and performance in parallel before the decision.";
  api.suggest(request, {
    kind: "subflow",
    mode: "update",
    name,
    flow: {
      entry: "both",
      steps: [
        {
          id: "both",
          name: "Check both",
          agent: "parallel",
          branches: ["security", "speed"],
          join: "join",
        },
        {
          id: "security",
          name: "Security",
          agent: "read",
          instructions: "Check security.",
        },
        {
          id: "speed",
          name: "Performance",
          agent: "read",
          instructions: "Check performance.",
          yes: "join",
        },
        {
          id: "join",
          name: "Compare",
          agent: "read",
          inputs: ["security", "speed"],
          yes: "final",
          no: "final",
        },
        decision,
      ],
    },
  });
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1240, height: 875 },
  });
  page.setDefaultTimeout(7500);
  const [cookie, value] = api.cookie.split("=");
  await page.context().addCookies([
    {
      url: api.origin,
      name: cookie,
      value,
      httpOnly: true,
      sameSite: "Strict",
    },
  ]);
  const commits = [],
    errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => {
    if (r.url().endsWith("/changes/apply")) commits.push(r.postDataJSON());
  });
  await page.goto(
    api.origin + "/#/projects/" + encodeURIComponent(repo) + "/workflow",
  );
  await page.getByRole("button", { name: "Assistant", exact: true }).click();
  const field = page.getByLabel("Message", { exact: true });
  await field.fill(request);
  const received = page.waitForResponse(
    (r) => r.url().endsWith("/assistant") && r.request().method() === "POST",
  );
  await field.press("Enter");
  const response = await received;
  assert.equal(response.status(), 200, await response.text());
  const { preview } = await response.json();
  await page.getByText(/Update subflow · Release checks · v1 → v2/).waitFor();
  await page
    .getByRole("button", { name: "Review change", exact: true })
    .click();
  const modal = page.getByRole("dialog", { name: "Review assistant change" });
  const map = modal.getByRole("region", {
    name: "Subflow map · Release checks",
  });
  await map.waitFor();
  assert.equal(await map.locator(".line-event").count(), 0);
  assert.equal(await map.locator('[data-route="start"]').count(), 0);
  assert.equal(await map.locator(".line-return").count(), 2);
  assert.equal(await map.locator(".line-card").count(), 5);
  await modal.getByText(/no trigger of its own/).waitFor();
  await modal.getByText("Linked workflows · org/payments v2").waitFor();
  await modal
    .getByText("In parallel · Security, Performance · Join at Compare")
    .waitFor();
  // Make Apply live before navigating, so a missing type="button" fails here.
  await modal.getByRole("checkbox").check();
  const apply = modal.getByRole("button", { name: "Apply changes" });
  assert.ok(await apply.isEnabled());
  await map.getByRole("button", { name: "Step 2: Security" }).click();
  const detail = modal.getByRole("group", { name: "Subflow step details" });
  await detail.getByText(/Test agent v1/).waitFor();
  await detail.getByText("Join at Compare").waitFor();
  await page.screenshot({ path: "target/subflow-review.png" });
  await page.setViewportSize({ width: 390, height: 785 });
  await map.getByRole("button", { name: "Go to Decision" }).press("Enter");
  await detail.getByText("Approve release?").waitFor();
  assert.ok(
    await detail.evaluate(
      (panel) =>
        panel.getBoundingClientRect().bottom <=
        panel
          .closest("dialog")
          .querySelector(".impactConfirm")
          .getBoundingClientRect().top +
          1,
    ),
  );
  assert.ok(await modal.evaluate((e) => e.scrollWidth <= e.clientWidth + 1));
  assert.deepEqual(commits, []);
  assert.equal((await api.snapshot()).projects[0].workflow, 1);
  await page.screenshot({ path: "target/subflow-review-390.png" });
  await apply.click();
  await modal.waitFor({ state: "hidden" });
  assert.deepEqual(commits, [{ id: preview.id, repo, acknowledge: true }]);
  assert.equal((await api.snapshot()).projects[0].workflow, 2);
  assert.deepEqual(errors, []);
});
