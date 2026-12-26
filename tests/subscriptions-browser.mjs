// Optional Mac browser exercise. Each provider is a local stub, installed
// only in the per-test HOME created by the server fixture.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { personal, until } from "./subscription-fixture.mjs";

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
  await page.goto(api.origin);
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
      console.error(await page.locator(".subs").innerText(), api.events());
      throw err;
    });
  await button("Sign in" + claude).waitFor();
  api.mode("normal");
  await button("Sign in" + claude).click();
  await button("Use this account" + claude).waitFor();
  await page
    .getByText("owner@example.invalid · max", { exact: true })
    .waitFor();
  assert.equal((await api.get("claude")).state, "confirm");
  await button("Use this account" + claude).click();
  await button("Use this account" + claude).waitFor({ state: "detached" });
  await button("Connections").click();
  await button("Sign in" + codex).click();
  await button("Use this account" + codex).waitFor();
  await page.screenshot({ path: "target/subscriptions-review.png" });
  await page.setViewportSize({ width: 390, height: 820 });
  await page.screenshot({ path: "target/subscriptions-390.png" });
  assert(
    await page.locator(".subs").evaluate((e) => e.scrollWidth <= e.clientWidth),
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
