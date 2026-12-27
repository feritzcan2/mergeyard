// Manual release check on a Mac. The native window is driven through its
// local test engine. No real account, profile or remote service is used.
import test from "node:test";
import assert from "node:assert/strict";
import { personal } from "./subscription-fixture.mjs";
import { runWindow } from "./mac-window.mjs";

async function exercise() {
  const one = (selector) => document.querySelector(selector);
  const wait = async (label, check) => {
    for (let i = 0; i < 200; i++) {
      const ready = check();
      if (ready) return ready;
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    throw new Error(
      "Missing " + label + ". " + (one('[role="alert"]')?.textContent ?? ""),
    );
  };
  const press = async (label, parent = document) => {
    const button = await wait(label, () =>
      Array.from(parent.querySelectorAll("button")).find(
        (b) =>
          !b.disabled &&
          b.getClientRects().length &&
          b.textContent.trim() === label,
      ),
    );
    button.click();
  };
  const fill = (el, text) => {
    Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(el),
      "value",
    ).set.call(el, text);
    el.dispatchEvent(
      new Event(el.tagName === "SELECT" ? "change" : "input", {
        bubbles: true,
      }),
    );
  };
  const account = (label, action) =>
    one(
      '.subs button[aria-label="' + action + " · " + label + ' subscription"]',
    );
  const providers = [
    ["Claude", "claude"],
    ["ChatGPT", "codex"],
  ];
  await wait("window", () => one("aside nav"));
  location.hash = "#/accounts";
  await wait(
    "first account",
    () => account("Claude", "Sign in") || account("Claude", "Disconnect"),
  );
  const signingIn = !!account("Claude", "Sign in");
  for (const [label] of providers) {
    if (signingIn) {
      (
        await wait(
          label + " sign in",
          () =>
            account(label, "Sign in")?.matches(":enabled") &&
            account(label, "Sign in"),
        )
      ).click();
      if (label === "Claude") continue;
      (
        await wait(
          label + " confirmation",
          () =>
            account(label, "Use this account")?.matches(":enabled") &&
            account(label, "Use this account"),
        )
      ).click();
    }
    await wait(
      label + " connected",
      () =>
        account(label, "Disconnect")?.matches(":enabled") &&
        !account(label, "Use this account"),
    );
  }
  if (signingIn) return "verified";
  const choose = async (parent, id) => {
    const sel = await wait(id + " selector", () =>
      parent.querySelector(".modelChoice select:enabled"),
    );
    await wait(id + " active", () =>
      sel.querySelector('option[value="' + id + '"]:enabled'),
    );
    fill(sel, id);
    await wait(
      id + " model",
      () => sel.value === id && parent.querySelector(".mcModel:enabled"),
    );
  };
  await wait("open chat", () => one(".openAssistant")).then((b) => b.click());
  const chat = await wait("panel", () => one(".assistant:not([hidden])"));
  for (const [, id] of providers) {
    await choose(chat, id);
    fill(chat.querySelector("textarea"), "Bu ekranı anlat.");
    await press("Send", chat);
    await wait("answer " + id, () =>
      chat.textContent.includes("Reply via " + id),
    );
  }
  chat.querySelector('[aria-label="Close assistant"]').click();
  for (const [, id] of providers) {
    await press("Run trial");
    const modal = await wait("Run trial", () =>
      one('form[aria-label="Run trial"]'),
    );
    await choose(modal, id);
    fill(
      Array.from(modal.querySelectorAll("select")).find((s) =>
        s.querySelector('option[value="org/payments"], option:not([value])'),
      ),
      "org/payments",
    );
    fill(
      modal.querySelector('input[type="number"]'),
      id === "claude" ? "199" : "201",
    );
    await press("Start review", modal);
    await wait(id + " review", () =>
      one(".runPage")?.textContent.includes("Reviewed by " + id),
    );
    // The run fills the page. The next trial starts from the list again.
    await press("Runs");
  }
  return "verified";
}

test("P23 · personal Mac window signs in once, reopens, chats and reviews with each program", async (t) => {
  const methods = [];
  const api = await personal(t, {}, (req, res) => {
    methods.push(req.method);
    res.end(
      JSON.stringify(
        req.url.includes("/files?")
          ? [{ filename: "a", patch: "+test" }]
          : {
              title: "Check",
              head: { sha: "a" },
              base: { sha: "b" },
              changed_files: 1,
            },
      ),
    );
  });
  await api.call("projects", { repo: "org/payments" });
  await runWindow(api, exercise, {}, 2);
  assert.deepEqual(
    api.events().map((e) => [e.provider, e.type]),
    [
      ["claude", "login"],
      ["codex", "login"],
    ],
  );
  assert.equal(api.sql("select count(*) from runs where state='Done'"), "2");
  assert.equal(
    api.sql(
      "select count(distinct json_extract(choice,'$.provider')) from personal_runs",
    ),
    "2",
  );
  assert.equal(api.sql("select count(*) from effects"), "0");
  assert.deepEqual(api.requests, []);
  assert(methods.length && methods.every((method) => method === "GET"));
  api.original();
});
