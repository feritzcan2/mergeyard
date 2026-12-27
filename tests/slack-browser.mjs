// Optional browser exercise for Integrations · Slack.
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { addAgent, server } from "./fixture.mjs";
import { change, channel, slack, workspace } from "./slack-fixture.mjs";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

test("Slack — set up the app, choose channels and people by name, remove them again", async (t) => {
  const mock = await slack(t);
  const api = await server(t, { MERGEYARD_FIXTURE_URL: mock.url });
  const browser = await chromium.launch();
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
  assert.equal(await form.getByLabel("Give the agent this").count(), 0);
  await form.getByLabel("Let the agent reply in Slack").check();
  const reads = form.getByLabel("Give the agent this project’s code");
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
  await channels.getByText("with a copy of this project’s code").waitFor();

  await button("Edit · #billing").click();
  const saves = page.getByRole("form", { name: "Settings for #billing" });
  await saves.getByLabel("Give the agent this project’s code").uncheck();
  await button("Save channel").click();
  await saves.waitFor({ state: "detached" });
  await button("Edit · #billing").click();
  assert.equal(
    await saves.getByLabel("Give the agent this project’s code").isChecked(),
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
  await people.getByRole("heading", { name: "octo → Alan" }).waitFor();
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

  await button("Unlink · octo").click();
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
  assert.deepEqual(issues, []);
});

test("Workflow — Slack requests start a path of the map and are followed there", async (t) => {
  const mock = await slack(t);
  const api = await server(t, {
    MERGEYARD_FIXTURE_URL: mock.url,
    MERGEYARD_SLACK_BOT_TOKEN: "xoxb-good",
    MERGEYARD_SLACK_APP_TOKEN: "xapp-1-A1-x",
  });
  const browser = await chromium.launch();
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
    lane.locator(".line-card", {
      has: page.getByRole("button", {
        name: RegExp("^Step \\d+: " + name + "$"),
      }),
    });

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
  // Open details leave the canvas its room, and it takes what the page has left.
  const canvas = async () => (await lane.boundingBox()).height;
  assert((await canvas()) >= 320);
  await page.setViewportSize({ width: 1280, height: 1300 });
  assert((await canvas()) >= 600);
  await page.screenshot({ path: "target/request-lane-tall.png" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await details.getByText("Slack settings can also give it").waitFor();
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
  await details.getByText("a copy of the default branch").waitFor();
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
  await page.getByRole("button", { name: "Details", exact: true }).click();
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
  // It opens like a run: the thread with every answer of the agent.
  await row.click();
  const talk = page.getByRole("region", { name: "Conversation" });
  await talk.getByText("Which month?").waitFor();
  assert.match(page.url(), /#\/runs\/slack\/1$/);
  assert.deepEqual(
    (await talk.locator(".rqWho b, .rqText").allTextContents()).join("\n"),
    [
      "Ada Lovelace",
      "Export invoices",
      "Channel agent",
      "Which month?",
      "Ada Lovelace",
      "Last month",
      "Channel agent",
      "Export last month’s invoices.",
    ].join("\n"),
  );
  await talk.getByText("Approved by Alan").waitFor();
  await page.getByRole("heading", { name: "Define", exact: true }).waitFor();
  await page.getByText("Input", { exact: true }).click();
  await page
    .getByRole("region", { name: "Input" })
    .getByText("Clarify the month", { exact: true })
    .waitFor();
  await page.getByRole("button", { name: "Back to Runs" }).click();
  await row.waitFor();
  await page.locator(".runRow:focus").waitFor();
  await page.goBack();
  await talk.waitFor();
  await page.reload();
  await talk.getByText("Which month?").waitFor();
  // From there it leads to its card, which a filter never hides.
  await page.goto(api.origin + "/#/requests");
  await page.getByRole("button", { name: /^In progress/ }).click();
  await page.getByText("No requests are in progress.").waitFor();
  await page.goto(api.origin + "/#/runs");
  await row.click();
  await page.getByRole("button", { name: "Show in Requests" }).click();
  await page.locator("#request-1:focus").waitFor();
  assert.match(page.url(), /#\/requests$/);
  await page.getByRole("button", { name: /^All/, pressed: true }).waitFor();
  await page.goto(api.origin + "/#/runs/slack/9");
  await page.getByText("This link does not match").waitFor();
  await page.goto(api.origin + "/#/requests");
  await page.getByRole("button", { name: "Details", exact: true }).click();
  await page.getByText("Decision by Alan").waitFor();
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
  await page.getByRole("button", { name: "Details", exact: true }).click();
  await page.getByText("Decision by Alan").waitFor();
  assert.deepEqual(issues, []);
});

test("Workflow — the steps behind an approved request are proposed, drawn and started", async (t) => {
  const f = await workspace(t);
  const { mock, api, apply, propose, until, say, press } = f;
  mock.files = { "export.js": "old" };
  mock.answer = { kind: "definition", text: "Export invoices as CSV." };
  await addAgent(api, f.cookie);
  // This project stays manual, so its first workflow starts nothing.
  await f.call("policy", { repo: "org/repo", watch: false });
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
  const browser = await chromium.launch();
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
    lane.locator(".line-card", {
      has: page.getByRole("button", {
        name: RegExp("^Step \\d+: " + name + "$"),
      }),
    });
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
      add("Approve", {
        id: "code",
        name: "Write code",
        type: "write",
        actor: "@only",
        instructions: "Build what the definition says",
      }),
      add("Write code", {
        id: "test",
        name: "Test",
        type: "command",
        instructions: "npm test",
      }),
    ],
  });
  await page
    .locator(".paForm textarea")
    .fill("After define an agent should write the code and open a PR");
  await page.keyboard.press("Enter");
  const draft = page.getByRole("region", {
    name: "Workflow draft for org/repo",
  });
  await draft.getByRole("button", { name: /: Test$/ }).waitFor();
  await draft.getByText("Slack request", { exact: true }).waitFor();
  await page.screenshot({ path: "target/slack-path-draft.png" });
  const review = page.getByRole("dialog");
  const accept = async () => {
    await review.getByLabel("I understand the change").check();
    await review.getByRole("button", { name: "Apply changes" }).click();
    await review.waitFor({ state: "detached" });
  };
  await button("Review change").click();
  await review.getByText("Slack request · Define").waitFor();
  await review.getByText("Ask for approval · In Slack").waitFor();
  await review.getByText(/^Starts from · The repository/).waitFor();
  await review.getByText(/^“Write code” starts once the definition/).waitFor();
  await page.screenshot({ path: "target/slack-path-review.png" });
  await accept();
  await button("Assistant").click();

  // The saved path has the same cards. Nothing can start yet.
  await card("Test").waitFor();
  await lane.getByText("Automation is off").waitFor();
  assert.equal(await page.getByText("No workflow yet").count(), 0);
  await card("Write code").getByText("Draft PR → default branch").waitFor();
  await card("Define").getByText("On default branch").waitFor();
  await card("Write code").getByText("On default branch").waitFor();
  await card("Write code").click();
  const details = page.getByRole("group", { name: /^Step \d+ details$/ });
  await details
    .getByText("The repository's default branch", { exact: true })
    .waitFor();
  await details
    .getByText(
      "A new branch, with a draft PR into the repository's default branch",
    )
    .waitFor();
  await page.screenshot({ path: "target/slack-path.png" });
  await card("Write code").click();

  await say("100.001", "Export invoices");
  await card("Approve").getByText("1 waiting for approval").waitFor();
  for (let i = 0; !mock.posted.length && i < 60; i++) await delay(50);
  await press(mock.posted[0], "Approve");
  await until((s) => s.requests[0].work === "Blocked");
  await page.goto(api.origin + "/#/requests");
  await page.getByText("Work not started").waitFor();
  await page.getByText(/approved, but automation is off/).waitFor();
  await page.screenshot({ path: "target/slack-work-blocked.png" });
  // The same reason leads back to the request.
  await page.getByRole("button", { name: /^Needs attention/ }).click();
  await page.getByText(/approved, but automation is off/).waitFor();
  await f.call("policy", { repo: "org/repo", watch: true });
  await page
    .getByRole("button", { name: "Slack request #1 · Export invoices" })
    .click();
  await page.getByRole("button", { name: "Back to Needs attention" }).click();
  mock.model = { status: 400 };
  await button("Start work").click();
  await until((s) => s.runs.some((r) => r.state === "Blocked"));
  await page.goto(api.origin + "/#/requests");
  const run = page.getByRole("button", { name: /^Run #\d+ · Write code/ });
  await run.waitFor();
  await page.screenshot({ path: "target/slack-work-started.png" });
  await run.click();
  await page.getByText("Slack request #1").first().waitFor();
  await page.screenshot({ path: "target/slack-run.png" });
  // The chain starts with the agent that settled the request.
  const chain = page.getByRole("group", { name: "Workflow chain" });
  await chain.getByRole("button", { name: /^Define/ }).click();
  await page.getByRole("heading", { name: "Define", exact: true }).waitFor();
  await chain.getByRole("button", { name: /^Write code/ }).click();
  await page
    .getByRole("heading", { name: "Write code", exact: true })
    .waitFor();
  await page.getByRole("button", { name: "Back to Slack" }).click();
  await page.getByRole("tab", { name: "Requests", selected: true }).waitFor();

  // While the agent works its page follows every step.
  let release;
  const thinking = new Promise((resolve) => (release = resolve));
  mock.answer = () => ({ kind: "question", text: "As CSV or PDF?" });
  mock.other = (req, res) => {
    if (req.url !== "/v1/messages" || !release) return false;
    void thinking.then(() =>
      res.end(
        JSON.stringify({
          stop_reason: "end_turn",
          content: [{ type: "text", text: JSON.stringify(mock.answer()) }],
        }),
      ),
    );
    return true;
  };
  const tool = (id, name, input) => ({
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name, input }] },
  });
  api.computer.events = (turn, key) => [
    { type: "system", subtype: "init", cwd: `/x/${key}/source` },
    {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "I look at the present export first." },
        ],
      },
    },
    tool("1", "Read", { file_path: `/x/${key}/source/export.js` }),
    {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "1", content: "old" }],
      },
    },
    tool("2", "Bash", { command: "npm run export -- --help" }),
  ];
  await say("200.001", "The export should have a second format");
  await page.goto(api.origin + "/#/runs");
  await page
    .getByRole("button", { name: /Channel agent.*second format/ })
    .click();
  await page.getByText("The agent is working…").waitFor();
  const talk = page.getByRole("region", { name: "Conversation" });
  await talk.getByText("npm run export -- --help").waitFor();
  await talk.getByText("Read export.js").click();
  await talk.getByText("old", { exact: true }).waitFor();
  await page.screenshot({ path: "target/slack-request-live.png" });
  release();
  await talk.getByText("As CSV or PDF?").waitFor();
  await page.getByText("The agent is working…").waitFor({ state: "detached" });
  await page.locator(".runState").getByText("Waiting for reply").waitFor();
  await page.screenshot({ path: "target/slack-request.png" });
  await page.setViewportSize({ width: 390, height: 820 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  );
  await page.screenshot({ path: "target/slack-request-390.png" });
  await page.setViewportSize({ width: 1700, height: 900 });
  await page.goto(api.origin + "/#/projects/org%2Frepo/workflow");
  await card("Write code").getByText("1 blocked").waitFor();
  assert.equal(await lane.getByText("Automation is off").count(), 0);
  // The start of the request named the default branch. The step now says
  // which branch it starts from and where its draft PR goes.
  await card("Write code").getByText("Draft PR → main").waitFor();
  await card("Define").getByText("On main").waitFor();
  await card("Write code").getByText("On main").waitFor();
  await card("Write code").click();
  await details.getByText("main (default branch)", { exact: true }).waitFor();
  await details
    .getByText("A new branch, with a draft PR into main (default branch)")
    .waitFor();
  await card("Write code").click();
  await page.setViewportSize({ width: 390, height: 820 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  );
  await page.screenshot({ path: "target/slack-path-390.png" });
  assert.deepEqual(issues, []);
});

test("Needs attention — a Slack request without a computer waits and says what to connect, and a retry continues it", async (t) => {
  const mock = await slack(t);
  const api = await server(t, {
    MERGEYARD_FIXTURE_URL: mock.url,
    MERGEYARD_SLACK_BOT_TOKEN: "xoxb-good",
    MERGEYARD_SLACK_APP_TOKEN: "xapp-1-A1-x",
  });
  const browser = await chromium.launch();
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
  const revoked = (value) =>
    execFileSync("sqlite3", [
      "-cmd",
      ".timeout 3000",
      api.options.env.MERGEYARD_HOME + "/mergeyard.db",
      "UPDATE computers SET revoked=" + value,
    ]);
  revoked("1");
  api.computer.disconnect();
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
  await page.getByRole("button", { name: /^Needs attention/ }).click();
  await page.getByText(/No computer is connected/).waitFor();
  await page.screenshot({ path: "target/slack-no-computer.png" });
  await page.goto(api.origin + "/#/projects/org%2Frepo/workflow");
  await page.getByText("No computer connected", { exact: true }).waitFor();
  assert.equal(mock.prompts, 0);
  // The request goes on by itself once the computer is there.
  revoked("NULL");
  await page.goto(api.origin + "/#/requests");
  await page.getByText("Waiting for reply").waitFor();
  await page.getByText("No computer connected").waitFor({ state: "detached" });
  // A failure names its reason, and a retry goes on.
  mock.model = { status: 401 };
  await mock.event("events_api", {
    type: "event_callback",
    team_id: "T10001",
    event_id: "ev2",
    event: {
      type: "app_mention",
      channel: "C10001",
      user: "U10001",
      ts: "200.001",
      text: "<@UBOT01> Another export",
    },
  });
  const snap = async () =>
    (
      await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
    ).json();
  await page.getByRole("button", { name: /^Needs attention/ }).click();
  await page.getByText(/API Error: 401/).waitFor();
  mock.model = undefined;
  await open("Retry agent");
  await page.getByText("Nothing needs you").waitFor();
  await page.goto(api.origin + "/#/requests");
  await page.getByText("Waiting for reply").nth(1).waitFor();
  assert.equal((await snap()).problems.length, 0);
});

test("Requests — groups, filter and details follow the state and stay through updates", async (t) => {
  const mock = await slack(t);
  const api = await server(t, { MERGEYARD_FIXTURE_URL: mock.url });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  page.setDefaultTimeout(6000);
  const issues = [];
  page.on("pageerror", (error) => issues.push(error.message));
  await page.goto(api.origin);
  await page.getByLabel("Pairing code").fill(api.code);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByRole("navigation", { name: "Integrations" }).waitFor();
  await page.evaluate(() =>
    fetch("/api/v1/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "org/repo" }),
    }),
  );

  const link = (channel, more) => ({
    repo: "org/repo",
    team: "T1",
    channel,
    requesters: "U1",
    approvers: "U2",
    prompt: "",
    enabled: 1,
    respond: 1,
    code: 0,
    ...more,
  });
  let id = 0;
  const ask = (title, state, more) => ({
    id: ++id,
    team: "T1",
    channel: "C1",
    repo: "org/repo",
    thread: String(1700000000 + id * 60),
    author: "U1",
    state,
    revision: 1,
    title,
    latest: title,
    reply: null,
    actor: null,
    work: null,
    pull: null,
    ...more,
  });
  const started = { work: "Started" };
  const requests = [
    ask("approval", "Awaiting approval", {
      reply: "The whole answer",
      revision: 2,
      latest: "Last month",
    }),
    ask("reply", "Waiting for reply"),
    ask("changes", "Changes requested"),
    ask("failed", "Blocked"),
    ask("unsure", "Uncertain"),
    ask("lost", "Missing"),
    ask("work held", "Approved", { work: "Blocked" }),
    ask("run blocked", "Approved", started),
    ask("run approval", "Approved", started),
    ask("stopped", "Approved", started),
    ask("no computer", "Received"),
    ask("answering", "Received"),
    ask("paused", "Received", { channel: "C2" }),
    ask("silent", "Received", { channel: "C3" }),
    ask("starting", "Approved", { work: "Pending" }),
    ask("running", "Defined", started),
    ask("declined", "Declined"),
    ask("defined", "Defined"),
    ask("approved", "Approved"),
    ask("ended", "Approved", { work: "Ended" }),
    ask("pull", "Approved", { ...started, pull: 7 }),
    ask("finished " + "with a very long title ".repeat(20), "Approved", {
      ...started,
      actor: "U2",
    }),
  ];
  const of = (title) => requests.find((r) => r.title.startsWith(title));
  const run = (title, state, more) => ({
    id: 100 + of(title).id,
    repo: "org/repo",
    number: -of(title).id,
    parent: null,
    sha: null,
    version: 1,
    step: "code",
    stepType: "write",
    label: "Write code",
    title: null,
    state,
    answer: null,
    created: 1700000000,
    assignment: null,
    setup: null,
    automatic: 1,
    ...more,
  });
  const runs = [
    run("run blocked", "Blocked"),
    run("run approval", "Awaiting approval", { stepType: "approval" }),
    run("stopped", "Cancelled"),
    run("running", "Reviewing"),
    run("pull", "Done", { answer: 1 }),
    run("finished", "Done", { answer: 1 }),
  ];
  const problem = (title, detail) => ({
    repo: "org/repo",
    code: "slack-request-" + of(title).id,
    detail,
    hits: 1,
  });
  const problems = [
    problem("no computer", "No computer is connected."),
    problem("failed", "The agent finished without a reply."),
  ];
  const sent = [];
  await page.route("**/api/v1/slack/requests/*/retry", async (route) => {
    sent.push([route.request().url(), route.request().postDataJSON()]);
    await route.fulfill({ status: 204 });
  });
  // Every update is a complete snapshot with these requests.
  let me;
  await page.route("**/api/v1/snapshot*", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    me = json.me;
    await route.fulfill({
      response,
      json: {
        ...json,
        requests: [...requests].reverse(),
        runs,
        links: [
          link("C1"),
          link("C2", { enabled: 0 }),
          link("C3", { respond: 0 }),
        ],
        names: [
          { id: "C1", name: "billing" },
          { id: "U1", name: "Ada" },
          { id: "U2", name: "Alan" },
        ],
        slack: [{ state: "Connected", team: "T1" }],
        problems,
      },
    });
  });
  await page.route("**/api/v1/updates*", (route) =>
    route.fulfill({ json: { cursor: 0, me, reset: true } }),
  );
  await page.reload();
  await page.goto(api.origin + "/#/requests");
  const section = (name) =>
    page.getByRole("region", { name: RegExp("^" + name) });
  const card = (title) => page.locator("#request-" + of(title).id);
  const titles = async (group) =>
    (await section(group).getByRole("heading", { level: 4 }).allTextContents())
      .map((text) => (text.startsWith("finished") ? "finished" : text))
      .reverse();
  await card("approval").waitFor();
  assert.deepEqual(await page.locator(".rqGroup > h3").allTextContents(), [
    "Needs action 11",
    "In progress 5",
    "Finished 6",
  ]);
  assert.deepEqual(await titles("Needs action"), [
    "approval",
    "reply",
    "changes",
    "failed",
    "unsure",
    "lost",
    "work held",
    "run blocked",
    "run approval",
    "stopped",
    "no computer",
  ]);
  assert.deepEqual(await titles("In progress"), [
    "answering",
    "paused",
    "silent",
    "starting",
    "running",
  ]);
  assert.deepEqual(await titles("Finished"), [
    "declined",
    "defined",
    "approved",
    "ended",
    "pull",
    "finished",
  ]);

  // Each card says in words where it stands and what is next.
  for (const [title, label, next] of [
    ["approval", "Awaiting approval", "Waiting for an approver in Slack"],
    ["no computer", "Waiting", "Continues once the problem is solved"],
    ["run blocked", "Work blocked", "“Write code” needs attention"],
    ["stopped", "Work stopped", "Start the work again to continue"],
    ["answering", "Working", "The agent is preparing an answer"],
    ["paused", "Received", "The channel is paused"],
    ["silent", "Received", "Agent replies are turned off"],
    ["running", "Working", "“Write code” is running"],
    ["pull", "Draft PR opened", "Review draft PR #7"],
  ]) {
    await card(title).getByText(label, { exact: true }).waitFor();
    await card(title).getByText(next, { exact: true }).waitFor();
  }
  await card("failed").getByText("finished without a reply").waitFor();
  const inside = (title, name) =>
    card(title).getByRole("button", { name, exact: true });
  const height = await card("finished")
    .getByRole("heading")
    .evaluate(
      (e) => e.clientHeight / parseFloat(getComputedStyle(e).lineHeight),
    );
  assert(height < 2.1, "The title takes " + height + " lines");

  // The actions keep their conditions. A resend asks first.
  await inside("failed", "Retry agent").click();
  await inside("unsure", "Check delivery").click();
  await inside("lost", "Check delivery").waitFor();
  await inside("work held", "Start work").waitFor();
  await inside("stopped", "Start work").waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Start work" }).count(),
    2,
  );
  page.once("dialog", (dialog) => dialog.dismiss());
  await inside("lost", "Authorize resend").click();
  page.once("dialog", (dialog) => dialog.accept());
  await inside("lost", "Authorize resend").click();
  for (let i = 0; sent.length < 3 && i < 60; i++) await delay(50);
  assert.deepEqual(
    sent.map(([url, body]) => [+url.split("/").at(-2), body.resend]),
    [
      [of("failed").id, false],
      [of("unsure").id, false],
      [of("lost").id, true],
    ],
  );

  // Filter and details work with the keyboard and tell their state.
  const answer = card("approval").getByText("The whole answer");
  assert.equal(await answer.isVisible(), false);
  const filter = (name, pressed) =>
    page
      .getByRole("group", { name: "Filter requests" })
      .getByRole("button", { name: RegExp("^" + name), pressed });
  await filter("Needs action", false).press("Enter");
  await filter("Needs action", true).waitFor();
  assert.equal(await page.locator(".rqGroup").count(), 1);
  const details = card("approval").getByRole("button", { name: "Details" });
  assert.equal(await details.getAttribute("aria-expanded"), "false");
  await details.press("Space");
  await answer.waitFor();
  await card("approval").getByText("Last month").waitFor();
  await card("approval").getByText("2 messages").waitFor();
  assert.equal(await details.getAttribute("aria-expanded"), "true");

  // New data keeps the filter and the open details.
  const update = () =>
    page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  requests.push(ask("newest", "Waiting for reply"));
  await update();
  await card("newest").waitFor();
  assert.equal((await titles("Needs action")).at(-1), "newest");
  await filter("Needs action 12", true).waitFor();
  assert.equal(await answer.isVisible(), true);

  // A request opened from the list leads back to its card.
  await inside("approval", "Open").click();
  await page.getByRole("button", { name: "Back to Slack" }).click();
  await page.locator("#request-1:focus").waitFor();
  await filter("Needs action", true).waitFor();
  assert.equal(await answer.isVisible(), true);

  // From Runs the filter gives way when it would hide the request.
  await page.goto(api.origin + "/#/runs");
  await page.getByRole("button", { name: /Channel agent.*declined/ }).click();
  await page.getByRole("button", { name: "Show in Requests" }).click();
  await page.locator(`#request-${of("declined").id}:focus`).waitFor();
  await filter("All", true).waitFor();

  await page.screenshot({ path: "target/slack-requests-groups.png" });
  await page.setViewportSize({ width: 390, height: 820 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  );
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: "target/slack-requests-groups-390.png" });

  requests.splice(0, requests.length, of("declined"));
  await update();
  await filter("In progress 0", false).click();
  await page.getByText("No requests are in progress.").waitFor();
  assert.deepEqual(issues, []);
});
