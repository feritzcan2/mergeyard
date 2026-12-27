// Optional Mac browser exercise. Each provider is a local stub, installed
// only in the per-test HOME created by the server fixture.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { connect, personal, turns, until } from "./subscription-fixture.mjs";

test("P23A · sign-in, cancel, account choice, reload and disconnect", async (t) => {
  assert.equal(process.platform, "darwin");
  const api = await personal(t);
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
  });
  const [name, value] = api.cookie.split("=");
  await page
    .context()
    .addCookies([
      { url: api.origin, name, value, httpOnly: true, sameSite: "Strict" },
    ]);
  const issues = [];
  page.on("pageerror", (error) => issues.push(error.message));
  page.setDefaultTimeout(7500);
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.goto(api.origin + "/#/accounts");
  const claude = " · Claude subscription",
    codex = " · ChatGPT subscription";
  await button("Sign in" + claude).waitFor();
  await button("Sign in" + codex).waitFor();
  await page.screenshot({ path: "target/subscriptions-empty.png" });
  api.mode("hang");
  await button("Sign in" + claude).click();
  await until(() => api.events()[0]?.type === "waiting");
  await page.reload();
  await button("Cancel sign-in" + claude)
    .click()
    .catch(async (err) => {
      console.error(
        await page.locator(".subs").first().innerText(),
        api.events(),
      );
      throw err;
    });
  await button("Sign in" + claude).waitFor();
  api.mode("normal");
  await button("Sign in" + claude).click();
  await button("Disconnect" + claude).waitFor();
  await page.locator(".subsState.ok").getByText("Connected").waitFor();
  assert.equal((await api.get("claude")).state, "connected");
  await button("Accounts").click();
  await button("Sign in" + codex).click();
  await button("Use this account" + codex).waitFor();
  await page.screenshot({ path: "target/subscriptions-review.png" });
  await page.setViewportSize({ width: 390, height: 820 });
  await page.screenshot({ path: "target/subscriptions-390.png" });
  assert(
    await page
      .locator(".subs")
      .first()
      .evaluate((e) => e.scrollWidth <= e.clientWidth),
  );
  await button("Use this account" + codex).click();
  await button("Use this account" + codex).waitFor({ state: "detached" });
  await page.reload();
  await page
    .getByText("owner@example.invalid · plus", { exact: true })
    .waitFor();
  await button("Disconnect" + codex).click();
  await button("Keep" + codex).click();
  assert.equal((await api.get("codex")).state, "connected");
  await button("Disconnect" + codex).click();
  await button("Confirm disconnect" + codex).click();
  await button("Sign in" + codex).waitFor();
  assert.equal((await api.get("codex")).state, "signedOut");
  assert.equal((await api.get("claude")).state, "connected");
  assert.equal(api.requests.length, 0);
  assert.deepEqual(issues, []);
  api.original();
});

if (process.env.MERGEYARD_TEST_WEBVIEW === "1")
  test("P23A · Mac WebView reopens with the same administrator and linked subscription", async (t) => {
    const { runWindow } = await import("./mac-window.mjs");
    const api = await personal(t);
    const owners = () =>
      Number(
        api.sql(
          "select count(*) from devices where role='admin' and revoked is null",
        ),
      );
    const before = owners();
    await runWindow(
      api,
      async () => {
        const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const button = (label) =>
          document.querySelector(
            '.subs [aria-label="' + label + ' · ChatGPT subscription"]',
          );
        const until = async (label, fn) => {
          for (let i = 0; i < 200; i++) {
            const value = fn();
            if (value) return value;
            await pause(60);
          }
          throw new Error(
            label +
              " " +
              (document.querySelector(".subs")?.textContent ||
                "No account screen"),
          );
        };
        location.hash = "#/accounts";
        await until(
          "Sign-in state",
          () => button("Sign in") || button("Disconnect"),
        );
        if (button("Sign in")) {
          button("Sign in").click();
          (
            await until("Account confirmation", () =>
              button("Use this account"),
            )
          ).click();
        }
        await until(
          "Account connected",
          () =>
            button("Disconnect") &&
            !button("Use this account") &&
            document
              .querySelector(".subs")
              ?.textContent.includes("owner@example.invalid · plus"),
        );
        await pause(1200);
        return "verified";
      },
      {},
      2,
    );
    assert.deepEqual(
      api.events().map((e) => e.type),
      ["login"],
      "Reopening should never ask the CLI to sign in twice",
    );
    assert.equal(owners(), before + 1);
    api.original();
  });

test("P23B · explicit model choice shared by chat and a PR trial, including phone layout", async (t) => {
  const calls = [];
  const api = await personal(t, {}, (req, res) => {
    calls.push(req.method);
    res.end(
      JSON.stringify(
        req.url.includes("/files?")
          ? [{ filename: "a", patch: "+diff sample" }]
          : {
              title: "Check",
              head: { sha: "abc" },
              base: { sha: "def" },
              changed_files: 1,
            },
      ),
    );
  });
  await api.call("projects", { repo: "org/payment" });
  for (const provider of ["codex", "claude"]) {
    await api.action(provider, "login", { attempt: crypto.randomUUID() });
    const { identity } = await api.get(provider);
    await api.action(provider, "confirm", { identity });
  }
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1270, height: 840 },
  });
  const [name, value] = api.cookie.split("=");
  await page
    .context()
    .addCookies([
      { url: api.origin, name, value, httpOnly: true, sameSite: "Strict" },
    ]);
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  const posted = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && /\/(trials|assistant)$/.test(req.url()))
      posted.push(req.postDataJSON());
  });
  page.setDefaultTimeout(7500);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const source = page.getByRole("group", { name: "Model source" });
  const select = source.getByRole("combobox");
  const field = source.getByRole("textbox", { name: "Model", exact: true });
  await page.goto(api.origin + "/#/accounts");
  await page
    .getByText("owner@example.invalid · plus", { exact: true })
    .waitFor();
  await button("Assistant").click();
  await select.selectOption("claude");
  await field.fill("chosen");
  const input = page.getByLabel("Message", { exact: true });
  await input.fill("Merhaba");
  await button("Send").click();
  await page.getByText(/Reply via claude/).waitFor();
  await select.selectOption("codex");
  await field.fill("bad model");
  await input.fill("Tek mesaj");
  assert(await button("Send").isDisabled());
  await field.fill("");
  await input.focus();
  assert.equal(await field.inputValue(), "default");
  await button("Send").click();
  await page.getByText(/Reply via codex/).waitFor();
  await page.screenshot({ path: "target/personal-chat.png" });
  await page.setViewportSize({ width: 390, height: 820 });
  await page.screenshot({ path: "target/personal-390.png" });
  assert(await source.evaluate((el) => el.scrollWidth <= el.clientWidth));
  await button("Close assistant").click();
  await page.reload();
  await page
    .getByText("owner@example.invalid · plus", { exact: true })
    .waitFor();
  await button("Run trial").first().click();
  await select.waitFor();
  assert.equal(await select.inputValue(), "codex");
  await field.fill("chosen");
  await page.getByLabel("GitHub repository").selectOption("org/payment");
  await page.getByLabel("Pull request number").fill("908");
  await page.screenshot({ path: "target/personal-trial.png" });
  assert(
    await page
      .getByRole("dialog")
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
  );
  await button("Start review").click();
  await page.getByText(/Reviewed by codex/).waitFor();
  assert.deepEqual(
    posted.map((p) => [p.personal.provider, p.personal.model]),
    [
      ["claude", "chosen"],
      ["codex", "default"],
      ["codex", "chosen"],
    ],
  );
  assert.equal(posted[1].message, "Tek mesaj");
  await api.action("codex", "disconnect");
  await page.reload();
  // The address keeps the run, whose page offers only its own discussion.
  await button("Back to Runs").click();
  await button("Assistant").click();
  await source.getByRole("alert").waitFor();
  await input.fill("Yeni mesaj");
  assert(await button("Send").isDisabled());
  assert.equal(await select.inputValue(), "codex");
  assert.deepEqual(errors, []);
  assert.equal(api.requests.length, 0);
  assert(calls.length > 0 && calls.every((m) => m === "GET"));
  api.original();
});

test("Assistant · a personal Claude follow-up proposes an Agent and a workflow without a server model", async (t) => {
  const api = await personal(t, {
    MERGEYARD_MODEL: "",
    MERGEYARD_ANTHROPIC_KEY: "",
  });
  const repo = "team/store";
  await api.call("projects", { repo });
  const { identity } = await connect(api, "claude");
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
  });
  page.setDefaultTimeout(7500);
  const [name, value] = api.cookie.split("=");
  await page
    .context()
    .addCookies([
      { url: api.origin, name, value, httpOnly: true, sameSite: "Strict" },
    ]);
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.goto(
    api.origin + "/#/projects/" + encodeURIComponent(repo) + "/workflow",
  );
  const panel = page.locator(".assistant");
  const source = panel
    .getByRole("group", { name: "Model source" })
    .getByRole("combobox");
  await source.selectOption("claude");
  const send = async (message, answer) => {
    api.mode("reply:" + JSON.stringify(answer));
    await panel.getByLabel("Message", { exact: true }).fill(message);
    await button("Send").click();
  };
  await send("Kod incelemesi için ne önerirsin?", {
    reply: "Bir akış hazırlayayım mı?",
  });
  await panel
    .getByText("Bir akış hazırlayayım mı?", { exact: false })
    .waitFor();
  await send("yap", {
    reply: "İnceleme hazır.",
    actions: [
      {
        kind: "agent",
        mode: "create",
        name: "Reviewer",
        fields: { expertise: "Review pull requests." },
      },
      {
        kind: "workflow",
        flow: {
          entry: "pr",
          steps: [
            {
              id: "pr",
              name: "İncele",
              agent: "read",
              actor: "Reviewer",
              instructions: "Review the change.",
            },
          ],
        },
      },
    ],
  });
  await button("Review plan").click();
  const dialog = page.getByRole("dialog", { name: "Review assistant change" });
  await dialog
    .getByText("Claude subscription (Claude Code) · default", { exact: true })
    .first()
    .waitFor();
  const calls = turns(api);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((t) => t.provider === "claude"));
  const [msg, raw] = calls[1].input.split("\n\nUNTRUSTED_DATA_JSON\n");
  assert.equal(msg, "yap");
  const data = JSON.parse(raw);
  assert.equal(data.newAgentProvider, "claude");
  assert.equal(data.history, undefined);
  assert.equal(calls[1].session, calls[0].session);
  assert.ok(calls[1].resumed);
  assert.ok(!raw.includes(identity));
  assert.equal((await api.snapshot()).agents.length, 0);
  await dialog.getByRole("checkbox").check();
  await button("Save 2 changes").click();
  await dialog.waitFor({ state: "hidden" });
  await button("Try workflow").waitFor();
  const state = await api.snapshot();
  assert.equal(JSON.parse(state.agents[0].body).provider, "claude");
  assert.equal(state.projects[0].workflow, 1);
  assert.equal(state.runs.length, 0);
  assert.deepEqual(api.requests, []);
  assert.deepEqual(api.other, []);
});
