// Optional browser exercise for Integrations · Slack.
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { addAgent, server } from "./fixture.mjs";
import { change, channel, slack, workspace } from "./slack-fixture.mjs";
import { connect, personal, turns } from "./subscription-fixture.mjs";
import { setTimeout as delay } from "node:timers/promises";

test("Slack — set up the app, choose channels and people by name, remove them again", async (t) => {
  const mock = await slack(t);
  const api = await server(t, { MERGEYARD_FIXTURE_URL: mock.url });
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  page.setDefaultTimeout(6000);
  const issues = [];
  page.on("pageerror", (error) => issues.push(error.message));
  page.on("dialog", (dialog) => {
    issues.push("Unexpected dialog: " + dialog.message());
    void dialog.dismiss();
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const links = () =>
    page.evaluate(
      async () => (await (await fetch("/api/v1/snapshot")).json()).links,
    );
  await page.goto(api.origin);
  await page.getByLabel("Pairing code").fill(api.code);
  await button("Connect").click();
  await page.getByRole("navigation", { name: "Integrations" }).waitFor();
  await page.evaluate(() =>
    fetch("/api/v1/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "org/repo" }),
    }),
  );
  await button("Slack").click();
  assert.match(page.url(), /#\/slack$/);

  // First visit: the steps are open and the app link carries its settings.
  const app = page.getByRole("region", { name: "Connection" });
  const create = app.getByRole("link", { name: /new app/ });
  assert.match(
    await create.getAttribute("href"),
    /^https:\/\/api\.slack\.com\/apps\?new_app=1&manifest_json=/,
  );
  assert.equal(await button("Link channel").isDisabled(), true);
  const tab = (name) => page.getByRole("tab", { name, exact: true });
  const selected = (name) =>
    page.getByRole("tab", { name, exact: true, selected: true }).waitFor();
  assert.equal(await page.getByRole("tab").count(), 0);
  assert.equal(await button("Requests").count(), 0);
  // An old link to Requests leads to the setup too.
  await page.goto(api.origin + "/#/requests");
  await page.waitForURL(/#\/slack$/);
  await app.waitFor();
  await page.screenshot({ path: "target/slack-setup.png", fullPage: true });
  await page.getByLabel("Bot token").fill("bad-bot");
  await page.getByLabel("App token").fill("xapp-1-A1-x");
  await button("Save and check").click();
  await page.getByText("bot token was rejected").waitFor();
  mock.scopes = mock.scopes.replace(",im:write", "");
  await page.getByLabel("Bot token").fill("xoxb-good");
  await button("Save and check").click();
  await app.getByText("Connected to Acme as @mergeyard").waitFor();
  await app.getByText(/needs more permissions: im:write/).waitFor();
  assert.equal(await app.locator("input").count(), 0);

  // Connecting splits the page. The setup goes on where it was.
  assert.deepEqual(await page.getByRole("tab").allTextContents(), [
    "Requests",
    "Configuration",
  ]);
  await selected("Configuration");
  await tab("Requests").click();
  await selected("Requests");
  assert.match(page.url(), /#\/requests$/);
  assert.equal(await app.count(), 0);
  await page.getByRole("heading", { name: "No requests yet" }).waitFor();
  await page.screenshot({ path: "target/slack-requests-empty.png" });
  await button("Link a channel").click();
  await selected("Configuration");
  await tab("Configuration").press("ArrowLeft");
  await selected("Requests");
  assert.equal(
    await tab("Requests").evaluate((e) => e === document.activeElement),
    true,
  );
  await page.keyboard.press("ArrowRight");
  await selected("Configuration");
  await page.reload();
  await selected("Configuration");
  // The menu opens Requests first and stays marked on both tabs.
  await button("Slack").click();
  await selected("Requests");
  assert.equal(await button("Slack").getAttribute("aria-current"), "page");
  await page.goBack();
  await selected("Configuration");
  assert.equal(await button("Slack").getAttribute("aria-current"), "page");

  // Channel and people are found by name. Enter chooses without saving.
  await button("Link channel").click();
  const form = page.getByRole("form", { name: "Link channel" });
  await button("Save channel").click();
  await form.getByText("Choose a channel.").waitFor();
  await form.getByLabel("Channel", { exact: true }).fill("bill");
  await page.screenshot({ path: "target/slack-picker.png" });
  await form.getByRole("button", { name: "#billing" }).click();
  await form.getByText("The app joins this channel when you save.").waitFor();
  const ask = form.getByLabel("Who can ask", { exact: true });
  await ask.fill("lovelace");
  await ask.press("Enter");
  await ask.fill("alan");
  await form.getByRole("button", { name: "Alan", exact: true }).click();
  await form.getByLabel("Who can approve", { exact: true }).fill("U10002");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await form.getByRole("button", { name: "Remove Alan · Who can ask" }).click();
  assert.equal(await form.getByLabel("Let the agent read this").count(), 0);
  await form.getByLabel("Let the agent reply in Slack").check();
  const reads = form.getByLabel("Let the agent read this project’s code");
  assert.equal(await reads.isChecked(), true);
  await page.screenshot({ path: "target/slack-channel.png", fullPage: true });
  assert.deepEqual(await links(), []);
  await button("Save channel").click();
  await form.waitFor({ state: "detached" });
  const channels = page.getByRole("region", { name: "Channels" });
  await channels.getByRole("heading", { name: "#billing org/repo" }).waitFor();
  await channels.getByText("Can ask: Ada Lovelace").waitFor();
  const [saved] = await links();
  assert.deepEqual(
    [
      saved.channel,
      saved.requesters,
      saved.approvers,
      saved.respond,
      saved.code,
    ],
    ["C10001", "U10001", "U10002", 1, 1],
  );
  await channels.getByText("Reads this project’s code").waitFor();

  await button("Edit · #billing").click();
  const saves = page.getByRole("form", { name: "Settings for #billing" });
  await saves.getByLabel("Let the agent read this project’s code").uncheck();
  await button("Save channel").click();
  await saves.waitFor({ state: "detached" });
  await button("Edit · #billing").click();
  assert.equal(
    await saves
      .getByLabel("Let the agent read this project’s code")
      .isChecked(),
    false,
  );
  await page.getByLabel("Accept requests from this channel").uncheck();
  await button("Save channel").click();
  await channels.getByText("Paused").waitFor();
  await tab("Requests").click();
  await page.getByText("The linked channels are paused.").waitFor();
  await button("Open channel settings").click();

  await button("Link person").click();
  await page.getByLabel("GitHub username").fill("octo");
  await page.getByLabel("Slack account", { exact: true }).fill("alan");
  await page.keyboard.press("Enter");
  await button("Link accounts").click();
  const people = page.getByRole("region", { name: "Notification recipients" });
  await people.getByRole("heading", { name: "octo → Alan org/repo" }).waitFor();
  await page.screenshot({ path: "target/slack.png", fullPage: true });

  await page.setViewportSize({ width: 390, height: 820 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  );
  await button("Edit · #billing").click();
  await page.screenshot({ path: "target/slack-390.png", fullPage: true });
  await page.setViewportSize({ width: 1280, height: 900 });

  await button("Unlink · octo · org/repo").click();
  await people.getByText("No one is linked yet.").waitFor();
  await button("Remove · #billing").click();
  await button("Keep").click();
  assert.equal((await links()).length, 1);
  await button("Remove · #billing").click();
  await button("Remove channel").click();
  await channels.getByText("No channel is linked yet.").waitFor();

  // Without tokens only the setup is left.
  await app.getByRole("button", { name: /^Manage/ }).click();
  await app.getByRole("button", { name: /^Disconnect/ }).click();
  await app
    .getByRole("group", { name: "Confirm" })
    .getByRole("button", { name: /^Disconnect/ })
    .click();
  await app.getByText("Not connected").waitFor();
  await page.getByRole("tab").first().waitFor({ state: "detached" });
  assert.match(page.url(), /#\/slack/);

  // Connections leads here instead of repeating the settings.
  await button("Connections").click();
  await page.getByRole("region", { name: "Server connections" }).waitFor();
  assert.equal(await page.getByRole("heading", { name: /^Slack/ }).count(), 0);
  assert.deepEqual(issues, []);
});

test("Workflow — Slack requests start a path of the map and are followed there", async (t) => {
  const mock = await slack(t);
  const api = await server(t, {
    MERGEYARD_FIXTURE_URL: mock.url,
    MERGEYARD_SLACK_BOT_TOKEN: "xoxb-good",
    MERGEYARD_SLACK_APP_TOKEN: "xapp-1-A1-x",
    MERGEYARD_ANTHROPIC_KEY: "key",
    MERGEYARD_MODEL: "model-1",
  });
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  page.setDefaultTimeout(8000);
  const issues = [];
  page.on("pageerror", (error) => issues.push(error.message));
  await page.goto(api.origin);
  await page.getByLabel("Pairing code").fill(api.code);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByRole("navigation", { name: "Integrations" }).waitFor();
  const cookie = (await page.context().cookies())
    .map((c) => c.name + "=" + c.value)
    .join("; ");
  const post = async (path, body) =>
    assert.equal((await api.post("/api/v1/" + path, body, cookie)).status, 204);
  await post("projects", { repo: "org/repo" });
  await post("projects", { repo: "org/other" });
  const lane = page.getByRole("region", { name: "Slack requests" });
  const step = (name) =>
    lane.getByRole("button", { name: RegExp("^Step \\d+: " + name + "$") });

  // Nothing is drawn for a project without a channel.
  await page.getByRole("button", { name: "Projects", exact: true }).click();
  await page.getByRole("heading", { name: "org/repo" }).waitFor();
  await page.goto(api.origin + "/#/projects/org%2Frepo/workflow");
  await page.getByText("No workflow yet").waitFor();
  assert.equal(await lane.count(), 0);
  const link = {
    repo: "org/repo",
    team: "T10001",
    channel: "C10001",
    requesters: "U10001",
    approvers: "U10002",
    prompt: "Clarify the month",
    enabled: true,
    respond: true,
    join: true,
  };
  await post("slack/links", link);
  await lane.getByRole("heading", { name: "#billing" }).waitFor();
  await lane.getByText("App mentioned").waitFor();
  await lane.getByText("0 requests").waitFor();
  await step("Approve").getByText("Alan").waitFor();
  await page.getByText("No workflow yet").waitFor();

  // A mention, a question, an answer, a definition, an approval.
  const say = (ts, text, extra = {}) =>
    mock.event("events_api", {
      type: "event_callback",
      team_id: "T10001",
      event_id: "ev" + ts,
      event: {
        type: "message",
        channel: "C10001",
        user: "U10001",
        ts,
        text,
        ...extra,
      },
    });
  await say("100.001", "<@UBOT01> Export invoices", { type: "app_mention" });
  await step("Define").getByText("1 waiting for a reply").waitFor();
  await lane.getByText("1 request", { exact: true }).waitFor();
  mock.answer = { kind: "definition", text: "Export last month’s invoices." };
  await say("100.002", "Last month", { thread_ts: "100.001" });
  await step("Approve").getByText("1 waiting for approval").waitFor();
  assert.equal(
    await step("Define")
      .getByText(/waiting/)
      .count(),
    0,
  );
  await page.screenshot({ path: "target/request-lane.png" });
  for (let i = 0; i < 50 && mock.posted.length < 2; i++) await delay(50);
  const definition = mock.posted.at(-1);
  const buttons = definition.blocks.find((b) => b.type === "actions").elements;
  await mock.event("interactive", {
    type: "block_actions",
    team: { id: "T10001" },
    user: { id: "U10002" },
    channel: { id: "C10001" },
    message: { ts: definition.ts, thread_ts: "100.001" },
    actions: [{ action_id: "mergeyard_Approve", value: buttons[0].value }],
  });
  await step("Approve").getByText("1 approved").waitFor();
  assert.equal(
    await step("Approve")
      .getByText(/waiting/)
      .count(),
    0,
  );

  // The details name the people and the rules, and lead to the settings.
  await step("Define").click();
  const details = page.getByRole("group", { name: "Step 1 details" });
  await details.getByText("Ada Lovelace").waitFor();
  await details.getByText("Clarify the month").waitFor();
  await details.getByText("model-1").waitFor();
  // Open details leave the canvas its room, and it takes what the page has left.
  const canvas = async () => (await lane.boundingBox()).height;
  assert((await canvas()) >= 320);
  await page.setViewportSize({ width: 1280, height: 1300 });
  assert((await canvas()) >= 600);
  await page.screenshot({ path: "target/request-lane-tall.png" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await details.getByText("Only the messages of its Slack thread").waitFor();
  await page.screenshot({ path: "target/request-lane-details.png" });

  // The step changes by asking for it. The map shows the result at once.
  await page.getByRole("button", { name: "Assistant", exact: true }).click();
  await details.getByRole("button", { name: "Discuss this step" }).click();
  mock.plan = () => ({
    reply: "Here is a suggestion.",
    action: {
      kind: "project",
      operation: {
        type: "slackChannel",
        code: true,
        ask: { add: ["Alan"] },
        instructions: "Read the code first.\nThen ask for the month.",
      },
    },
  });
  await page.locator(".paForm textarea").fill("Let define read the code");
  await page.keyboard.press("Enter");
  await page.getByText("Slack channel · #billing").waitFor();
  await page.screenshot({ path: "target/request-lane-assistant.png" });
  await page.getByRole("button", { name: "Review change" }).click();
  const review = page.getByRole("dialog", { name: "Review assistant change" });
  await review.getByText("Can read this project’s code").waitFor();
  await review.getByText("Then ask for the month.").waitFor();
  await page.screenshot({ path: "target/slack-review.png" });
  await review.getByLabel("I understand the change").check();
  await review.getByRole("button", { name: "Apply changes" }).click();
  await review.waitFor({ state: "detached" });
  await details.getByText("code on the default branch").waitFor();
  await details.getByText("Ada Lovelace, Alan").waitFor();
  await page.getByRole("button", { name: "Assistant", exact: true }).click();
  await page.setViewportSize({ width: 390, height: 820 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  );
  await page.screenshot({ path: "target/request-lane-390.png" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await details.getByRole("button", { name: "Open Requests" }).click();
  await page.getByText("org/repo · #billing · Ada Lovelace").waitFor();
  await page.getByText("Decision by Alan").waitFor();
  await page
    .getByRole("heading", { name: "Export invoices", exact: true })
    .waitFor();
  await page.getByRole("tab", { name: "Requests", selected: true }).waitFor();
  await page.screenshot({ path: "target/slack-requests.png" });
  // The channel agent's work is in Runs too, next to the steps it starts.
  await page.goto(api.origin + "/#/runs");
  const row = page
    .getByRole("button", { name: /Channel agent.*Export invoices/ })
    .filter({ hasText: "org/repo Slack request #1 · Define" });
  await row.getByText("Approved", { exact: true }).waitFor();
  await page.screenshot({ path: "target/slack-runs.png" });
  await row.click();
  await page.getByRole("tab", { name: "Requests", selected: true }).waitFor();
  await page.locator("#request-1:focus").waitFor();
  await page.setViewportSize({ width: 390, height: 820 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  );
  await page.screenshot({ path: "target/slack-requests-390.png" });
  await page.setViewportSize({ width: 1280, height: 900 });

  // Another project keeps its own map. A paused channel says so.
  await page.goto(api.origin + "/#/projects/org%2Fother/workflow");
  await page.getByText("No workflow yet").waitFor();
  assert.equal(await lane.count(), 0);
  await post("slack/links", { ...link, enabled: false, join: false });
  await page.goto(api.origin + "/#/projects/org%2Frepo/workflow");
  await lane.getByText("Paused").waitFor();
  await step("Define").getByText("Replies are off").waitFor();

  // A lost connection keeps the tabs and says so.
  const tab = (name, selected) => page.getByRole("tab", { name, selected });
  await page.goto(api.origin + "/#/requests");
  await tab("Requests", true).waitFor();
  assert.equal(await page.getByText("Slack is not connected now").count(), 0);
  mock.drop();
  await page.getByText("Slack is not connected now").waitFor();
  assert.equal(await page.getByRole("tab").count(), 2);

  // Without tokens the menu leads to the setup, and earlier requests stay.
  await page.route("**/api/v1/snapshot*", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    for (const c of json.connections)
      if (c.key.startsWith("MERGEYARD_SLACK_")) c.configured = false;
    await route.fulfill({ response, json });
  });
  await page.reload();
  await page.getByRole("button", { name: "Slack", exact: true }).click();
  await tab("Configuration", true).waitFor();
  await page
    .getByRole("region", { name: "Connection" })
    .getByText("Not connected")
    .waitFor();
  await tab("Requests", false).click();
  await page.getByText("Decision by Alan").waitFor();
  assert.deepEqual(issues, []);
});

test("Workflow — the steps behind an approved request are proposed, drawn and started", async (t) => {
  const f = await workspace(t);
  const { mock, api, apply, propose, until, say, press } = f;
  mock.files = { "export.js": "old" };
  mock.answer = { kind: "definition", text: "Export invoices as CSV." };
  await addAgent(api, f.cookie, ["src/"]);
  await apply(
    await propose(
      channel({
        channel: "billing",
        ask: { add: ["ada"] },
        approve: { add: ["alan"] },
        reply: true,
      }),
    ),
  );
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1700, height: 900 },
  });
  page.setDefaultTimeout(8000);
  const issues = [];
  page.on("pageerror", (error) => issues.push(error.message));
  const [name, value] = f.cookie.split("=");
  await page
    .context()
    .addCookies([
      { url: api.origin, name, value, httpOnly: true, sameSite: "Strict" },
    ]);
  await page.goto(api.origin + "/#/projects/org%2Frepo/workflow");
  const button = (name) => page.getByRole("button", { name, exact: true });
  const lane = page.getByRole("region", { name: "Slack requests" });
  const card = (name) =>
    lane.getByRole("button", { name: RegExp("^Step \\d+: " + name + "$") });
  await card("Approve").waitFor();

  // One sentence in the chat adds the whole path behind the approval.
  const add = (after, step) => ({
    kind: "addStep",
    after,
    branch: "yes",
    step,
  });
  mock.plan = () => ({
    reply: "The approved request is built, tested and opened as a draft PR.",
    actions: [
      change("draftAccess", { all: true }),
      add("Approve", {
        id: "code",
        name: "Write code",
        agent: "write",
        actor: "@only",
        instructions: "Build what the definition says",
      }),
      add("Write code", {
        id: "test",
        name: "Test",
        agent: "command",
        instructions: "npm test",
      }),
      add("Test", { id: "pr", name: "Open PR", agent: "proposal" }),
    ],
  });
  await page
    .locator(".paForm textarea")
    .fill("After define an agent should write the code and open a PR");
  await page.keyboard.press("Enter");
  const draft = page.getByRole("region", {
    name: "Workflow draft for org/repo",
  });
  await draft.getByRole("button", { name: /: Open PR$/ }).waitFor();
  await draft.getByText("Slack request", { exact: true }).waitFor();
  await page.screenshot({ path: "target/slack-path-draft.png" });
  // Wider draft access is a decision of its own, before the workflow.
  const review = page.getByRole("dialog");
  const accept = async () => {
    await review.getByLabel("I understand the change").check();
    await review.getByRole("button", { name: "Apply changes" }).click();
    await review.waitFor({ state: "detached" });
  };
  await button("Review change").click();
  await review.getByText("After · All files").waitFor();
  await accept();
  await button("Review change").click();
  await review.getByText("Slack request · Define").waitFor();
  await review.getByText("Human approval · In Slack").waitFor();
  await review.getByText(/^Starts from · The repository/).waitFor();
  await review.getByText(/^“Write code” starts once the definition/).waitFor();
  await page.screenshot({ path: "target/slack-path-review.png" });
  await accept();
  await button("Assistant").click();

  // The saved path has the same cards. Nothing can start yet.
  await card("Open PR").waitFor();
  await lane.getByText("Automation is off").waitFor();
  assert.equal(await page.getByText("No workflow yet").count(), 0);
  await card("Write code").click();
  const details = page.getByRole("group", { name: /^Step \d+ details$/ });
  await details.getByText("The repository's default branch").waitFor();
  await page.screenshot({ path: "target/slack-path.png" });
  await card("Write code").click();

  await say("100.001", "Export invoices");
  await card("Approve").getByText("1 waiting for approval").waitFor();
  for (let i = 0; !mock.posted.length && i < 60; i++) await delay(50);
  await press(mock.posted[0], "Approve");
  await until((s) => s.requests[0].work === "Blocked");
  await page.goto(api.origin + "/#/requests");
  await page.getByText("Work has not started").waitFor();
  await page.getByText(/approved, but automation is off/).waitFor();
  await page.screenshot({ path: "target/slack-work-blocked.png" });
  // The reason is a problem that leads back to the request.
  await page.getByRole("button", { name: /^Problems/ }).click();
  await page.getByText(/approved, but automation is off/).waitFor();
  await f.call("policy", { repo: "org/repo", watch: true, publish: true });
  await button("Open Requests").click();
  await button("Start work").click();
  // This project has no runner, so the first step stops with its reason.
  await until((s) => s.runs.some((r) => r.state === "Blocked"));
  const run = page.getByRole("button", { name: /^Run #\d+ · Write code/ });
  await run.waitFor();
  await page.screenshot({ path: "target/slack-work-started.png" });
  await run.click();
  await page.getByText("Slack request #1").first().waitFor();
  await page.screenshot({ path: "target/slack-run.png" });
  await page.goto(api.origin + "/#/projects/org%2Frepo/workflow");
  await card("Write code").getByText("1 blocked").waitFor();
  assert.equal(await lane.getByText("Automation is off").count(), 0);
  await page.setViewportSize({ width: 390, height: 820 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  );
  await page.screenshot({ path: "target/slack-path-390.png" });
  assert.deepEqual(issues, []);
});

test("Problems — a Slack request without a model says what to connect, and a retry continues it", async (t) => {
  const mock = await slack(t);
  const api = await server(t, {
    MERGEYARD_FIXTURE_URL: mock.url,
    MERGEYARD_SLACK_BOT_TOKEN: "xoxb-good",
    MERGEYARD_SLACK_APP_TOKEN: "xapp-1-A1-x",
  });
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  page.setDefaultTimeout(8000);
  await page.goto(api.origin);
  await page.getByLabel("Pairing code").fill(api.code);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByRole("navigation", { name: "Integrations" }).waitFor();
  const cookie = (await page.context().cookies())
    .map((c) => c.name + "=" + c.value)
    .join("; ");
  const post = async (path, body) =>
    assert.equal((await api.post("/api/v1/" + path, body, cookie)).status, 204);
  await post("projects", { repo: "org/repo" });
  await post("slack/links", {
    repo: "org/repo",
    team: "T10001",
    channel: "C10001",
    requesters: "U10001",
    approvers: "U10002",
    prompt: "Clarify the month",
    enabled: true,
    respond: true,
    join: true,
  });
  await mock.event("events_api", {
    type: "event_callback",
    team_id: "T10001",
    event_id: "ev1",
    event: {
      type: "app_mention",
      channel: "C10001",
      user: "U10001",
      ts: "100.001",
      text: "<@UBOT01> Export invoices",
    },
  });

  const open = (name) =>
    page.getByRole("button", { name, exact: true }).first().click();
  await page.getByRole("button", { name: /^Problems/ }).click();
  await page.getByText("No model is connected for this channel.").waitFor();
  await page.screenshot({ path: "target/slack-no-model.png" });
  await open("Slack settings");
  await page.getByText("The agent cannot reply in #billing yet.").waitFor();
  await page.screenshot({ path: "target/slack-no-model-settings.png" });

  // Connected in the app. The key is checked by other tests, not here.
  await post("connections", { key: "MERGEYARD_ANTHROPIC_KEY", value: "key" });
  await post("connections", { key: "MERGEYARD_MODEL", value: "model-1" });
  await page
    .getByText("The agent cannot reply in #billing yet.")
    .waitFor({ state: "detached" });
  await page.getByText("Model: Server API · model-1").waitFor();
  const snap = async () =>
    (
      await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
    ).json();
  // Every failure of the model names its own way out.
  for (const [model, text] of [
    [{ status: 401 }, /rejected the API key/],
    [{ status: 404 }, /does not know the default model/],
    [{ status: 429 }, /rate limit/],
    [{ status: 400 }, /model call failed/],
    [{ stop: "max_tokens" }, /cut off/],
    [{ stop: "refusal" }, /declined this request/],
    [{ text: "Which month?" }, /unexpected format/],
  ]) {
    mock.model = model;
    const [request] = (await snap()).requests;
    await post("slack/requests/" + request.id + "/retry", {
      revision: request.revision,
    });
    let found = "";
    for (let i = 0; i < 100 && !text.test(found); i++) {
      await delay(60);
      found = (await snap()).problems.map((p) => p.detail).join();
    }
    assert.match(found, text);
  }
  mock.model = undefined;
  await page.getByRole("button", { name: /^Problems/ }).click();
  await open("Open Requests");
  await open("Retry agent");
  await page.getByText("Waiting for reply").waitFor();
  await page.getByText("Which month?").waitFor();
  assert.equal((await snap()).problems.length, 0);
});

if (process.platform === "darwin")
  test("Slack — a channel answers with the subscription its administrator lends, and with nothing else", async (t) => {
    const mock = await slack(t);
    const api = await personal(t, {
      MERGEYARD_FIXTURE_URL: mock.url,
      MERGEYARD_SLACK_BOT_TOKEN: "xoxb-good",
      MERGEYARD_SLACK_APP_TOKEN: "xapp-1-A1-x",
      MERGEYARD_ANTHROPIC_KEY: undefined,
      MERGEYARD_MODEL: undefined,
    });
    const agent = await connect(api, "claude");
    const reply = (kind, text) =>
      api.mode("reply:" + JSON.stringify({ kind, text }));
    reply("question", "Which month?");
    const link = {
      repo: "org/repo",
      team: "T10001",
      channel: "C10001",
      requesters: "U10001",
      approvers: "U10002",
      prompt: "Clarify the month",
      enabled: true,
      respond: true,
      join: true,
    };
    await api.call("projects", { repo: "org/repo" });
    await api.call("slack/links", link);
    const snap = async () =>
      (
        await fetch(api.origin + "/api/v1/snapshot", {
          headers: { cookie: api.cookie },
        })
      ).json();
    const state = async (wanted) => {
      let last;
      for (let i = 0; i < 200; i++) {
        last = await snap();
        if (last.requests[0]?.state === wanted) return last;
        await delay(60);
      }
      assert.fail(JSON.stringify([last.requests, last.problems]));
    };
    const say = (ts, text, extra) =>
      mock.event("events_api", {
        type: "event_callback",
        team_id: "T10001",
        event_id: "ev" + ts,
        event: { channel: "C10001", user: "U10001", ts, text, ...extra },
      });
    // A connected account is not used until someone chooses it.
    await say("100.001", "<@UBOT01> Export invoices", { type: "app_mention" });
    await state("Blocked");
    assert.deepEqual(turns(api), []);

    const browser = await chromium.launch({ channel: "chrome" });
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 1280, height: 900 },
    });
    page.setDefaultTimeout(8000);
    const [name, value] = api.cookie.split("=");
    await page
      .context()
      .addCookies([
        { url: api.origin, name, value, httpOnly: true, sameSite: "Strict" },
      ]);
    await page.goto(api.origin);
    const button = (name) => page.getByRole("button", { name, exact: true });
    await page.getByRole("button", { name: /^Problems/ }).click();
    await button("Slack settings").click();
    await button("Edit · #billing").click();
    const form = page.getByRole("form", { name: "Settings for #billing" });
    await form.getByText("Choose your subscription").waitFor();
    await form.getByLabel("Use").selectOption("claude");
    await form.getByText("Everyone who can ask here uses this").waitFor();
    await form.getByLabel("Use").scrollIntoViewIfNeeded();
    await page.screenshot({ path: "target/slack-subscription.png" });
    await button("Save channel").click();
    await page
      .getByText("Model: Claude subscription (Claude Code) · default")
      .waitFor();
    await page.getByRole("tab", { name: "Requests" }).click();
    await button("Retry agent").click();
    let s = await state("Waiting for reply");
    assert.equal(s.problems.length, 0);
    assert.equal(mock.posted[0].blocks[0].text.text, "Which month?");
    assert.match(turns(api)[0].instructions, /Clarify the month/);
    assert.match(turns(api)[0].input, /Export invoices/);
    reply("definition", "Export last month’s invoices.");
    await say("100.002", "Last month", {
      type: "message",
      thread_ts: "100.001",
    });
    s = await state("Awaiting approval");
    assert.equal(s.requests[0].reply, "Export last month’s invoices.");

    // The choice is still there on the next edit, and the map names it.
    await page.goto(api.origin + "/#/projects/org%2Frepo/workflow");
    await button("Step 1: Define").click();
    await page
      .getByRole("group", { name: "Step 1 details" })
      .getByText("Claude subscription (Claude Code) · default")
      .waitFor();
    assert.equal(await page.getByText("No model connected").count(), 0);
    await page
      .getByRole("navigation", { name: "Integrations" })
      .getByRole("button", { name: "Slack" })
      .click();
    await page.getByRole("tab", { name: "Configuration" }).click();
    await button("Edit · #billing").click();
    assert.equal(await form.getByLabel("Use").inputValue(), "claude");
    await button("Save channel").click();
    await form.waitFor({ state: "detached" });
    assert.equal((await snap()).links[0].provider, "claude");
    assert(!JSON.stringify(await snap()).includes(agent.identity));

    // Another administrator cannot lend this account, nor keep it when they
    // change who may ask.
    await api.call("slack/links", { ...link, agent }, 400, api.admin2);
    assert.equal((await snap()).links[0].provider, "claude");
    await api.call("slack/links", { ...link, respond: false, agent });
    assert.equal((await snap()).links[0].provider, null);
    await api.call("slack/links", { ...link, agent });
    await api.call(
      "slack/links",
      { ...link, requesters: "U10001,U10002" },
      204,
      api.admin2,
    );
    assert.equal((await snap()).links[0].provider, null);

    // A new sign-in does not take over the channel by itself. One decision
    // lends it, and the request that had stopped continues.
    await api.call("slack/links", { ...link, agent });
    assert.equal((await snap()).links[0].lapsed, false);
    const earlier = "f".repeat(64);
    api.sql(
      "UPDATE slack_agents SET choice=json_set(choice,'$.identity','" +
        earlier +
        "')",
    );
    assert.equal((await snap()).links[0].lapsed, true);
    await say("150.001", "<@UBOT01> After the sign-in", {
      type: "app_mention",
    });
    s = await state("Blocked");
    assert.match(s.problems[0].detail, /sign-in.*Use current sign-in/);
    const note = page
      .getByRole("status")
      .filter({ hasText: "cannot reply in" });
    await note.getByText("Everyone who can ask there").waitFor();
    await page.getByText("Agent cannot reply, its sign-in").waitFor();
    await page.getByRole("tab", { name: "Requests" }).click();
    await note.getByRole("button").waitFor();
    await page.screenshot({ path: "target/slack-lapsed.png" });
    const account = { team: link.team, channel: link.channel, agent };
    await api.call("slack/links/account", account, 400, api.admin2);
    await api.call(
      "slack/links/account",
      { ...account, agent: { ...agent, model: "opus" } },
      409,
    );
    await api.call(
      "slack/links/account",
      { ...account, agent: { ...agent, identity: earlier } },
      400,
    );
    reply("question", "Which quarter?");
    await note.getByRole("button", { name: "Use current sign-in" }).click();
    s = await state("Waiting for reply");
    assert.equal(s.problems.length, 0);
    assert.equal(s.links[0].lapsed, false);
    assert.equal(s.links[0].requesters, link.requesters);
    await note.waitFor({ state: "detached" });

    // A signed-out account stops the agent. The server API is no fallback.
    await api.call("connections", {
      key: "MERGEYARD_ANTHROPIC_KEY",
      value: "key",
    });
    await api.call("connections", { key: "MERGEYARD_MODEL", value: "model-1" });
    await api.action("claude", "disconnect");
    assert.equal((await snap()).links[0].lapsed, true);
    await note.getByRole("button", { name: "Use current sign-in" }).click();
    await note.getByText("Sign in under Accounts on this Mac first").waitFor();
    await say("200.001", "<@UBOT01> Another one", { type: "app_mention" });
    await state("Blocked");
    assert.equal(mock.prompts, 0);
    await api.call("slack/links/remove", { team: "T10001", channel: "C10001" });
    assert.equal(api.sql("SELECT count(*) FROM slack_agents").trim(), "0");
    api.original();
  });
