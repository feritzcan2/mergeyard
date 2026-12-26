// P21–22. One scenario for the instrumented Mac WebView and the Chrome dashboard.
// The workflow is fixture data. The editor is only driven through its controls.
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { assistantData, assistantServer } from "./assistant-fixture.mjs";

const actor = "Senior .NET Developer";
const expertise = "Review .NET services and write minimal source edits.";
const paths = ["tests/", "src/"];
const repo = "org/billing";
const message =
  "org/billing projesini oluştur. Senior .NET Developer ile güvenlik ve performans incelemelerini, test ve hata düzeltme taslaklarını kur. tests/ ve src/ için taslak izni ver.";
const follow = "Seçtiğim adımda pahalı sorguları da incele.";
const change = "Yavaş sorguları ve gereksiz tahsisleri incele.";
const update =
  "Ortak Senior .NET Developer için veri tutarlılığı uzmanlığı ekle.";
const upgraded = "Validate .NET services and database consistency.";
const revoke = "Bu projede src/ taslak iznini kaldır.";
const tasks = [
  ["security", "Security Review", "Check authorization boundaries."],
  ["performance", "Performance Review", "Review allocations."],
  [
    "tests",
    "Write Unit Tests",
    "Add assertions for the reviewed change.",
    "tests/BillTests.cs",
  ],
  ["fix", "Fix Bugs", "Correct the defect in the review.", "src/Bill.cs"],
];

function arrange(api) {
  api.suggest(update, {
    kind: "agent",
    mode: "update",
    name: actor,
    fields: { expertise: upgraded },
  });
  api.suggest(revoke, {
    kind: "project",
    operation: { type: "draftAccess", remove: ["src/"] },
  });
  const steps = tasks.map(([id, name, instructions, path], i) => ({
    id,
    name,
    actor,
    instructions,
    agent: path ? "write" : "read",
    path,
    yes: tasks[i + 1]?.[0],
    inputs: i ? ["security"] : [],
  }));
  api.responses.set(message, {
    reply: "Review these changes.",
    actions: [
      { kind: "createProject", owner: "org", name: "billing" },
      {
        kind: "agent",
        mode: "create",
        name: actor,
        fields: { expertise, draftPaths: paths },
      },
      { kind: "project", operation: { type: "draftAccess", add: paths } },
      { kind: "workflow", flow: { entry: "security", steps } },
    ],
  });
  api.suggest(follow, {
    kind: "step",
    name: "@selected",
    fields: { instructions: change },
  });
}

// This function also runs in a WKWebView, so it only uses browser APIs.
async function exercise({
  message,
  follow,
  update,
  upgraded,
  revoke,
  tasks,
  actor,
  change,
  expertise,
  repo,
}) {
  const one = (selector) => document.querySelector(selector);
  const assert = (ok, label) => {
    if (!ok) throw new Error(label);
  };
  const wait = async (label, current) => {
    for (let i = 0; i < 250; i++) {
      const result = current();
      if (result) return result;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    throw new Error(
      "Missing " + label + ". " + (one('[role="alert"]')?.textContent ?? ""),
    );
  };
  const press = async (label, parent = document) => {
    const button = await wait(label, () =>
      [...parent.querySelectorAll("button")].find(
        (b) =>
          !b.disabled &&
          b.getClientRects().length &&
          b.textContent.trim() === label,
      ),
    );
    button.click();
  };
  const send = async (text) => {
    const box = await wait("message field", () =>
      one('.assistant textarea[aria-label="Message"]:enabled'),
    );
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    ).set;
    setter.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await press("Send", one(".assistant"));
  };
  const inspect = async () => {
    await press("Review change", one(".assistant"));
    const dialog = await wait("review dialog", () => one("dialog[open]"));
    const box = dialog.querySelector('input[type="checkbox"]');
    assert(box, "Risk acknowledgement is missing");
    assert(
      dialog.querySelector("button.primary").disabled,
      "Skipped acknowledgement",
    );
    box.click();
    await press("Apply changes", dialog);
    await wait("application", () => !one("dialog[open]"));
  };
  await press("Assistant");
  await wait(
    "Workspace",
    () => one('[aria-label="Assistant scope"]')?.value === "@workspace",
  );
  await send(message);
  const draft = await wait("draft", () =>
    one('[aria-label="Workflow draft for ' + repo + '"]'),
  );
  assert(
    one('[aria-label="Assistant scope"]').value === "@workspace",
    "Project was created before approval",
  );
  assert(
    draft.textContent.includes(actor),
    "The proposed agent is missing from the draft",
  );
  await wait("performance card", () =>
    draft.querySelector('button[aria-label^="Step 2:"]'),
  ).then((b) => b.click());
  await press("Discuss this step", draft);
  await send(follow);
  await wait(
    "updated task",
    () =>
      draft.textContent.includes(change) ||
      one(".wfDraft")?.textContent.includes(change),
  );
  // The new Agent's write access, the project's paths and the workflow
  // using them each require a separate decision after project creation.
  for (let remaining = 3; remaining >= 0; remaining--) {
    await wait(
      "remaining approvals " + remaining,
      () =>
        one(".paPlan") &&
        document.querySelectorAll(".paPlan .separateApprovals > div").length ===
          remaining,
    );
    if (remaining < 3)
      assert(
        one(".paReason")?.textContent,
        "Missing reason for a separate approval",
      );
    await inspect();
  }
  await wait("saved workflow", () =>
    one(".wfHead")?.textContent.includes("v1"),
  );
  for (const [i, [, name, task, path]] of tasks.entries()) {
    const card = await wait(name, () =>
      one('.wf button[aria-label="Step ' + (i + 1) + ": " + name + '"]'),
    );
    card.scrollIntoView({ block: "nearest", inline: "center" });
    card.click();
    const detail = await wait("details " + name, () =>
      one('.wfDetail[aria-label="Step ' + (i + 1) + ' details"]'),
    );
    assert(detail.textContent.includes(actor), "Wrong Agent for " + name);
    if (path)
      assert(detail.textContent.includes(path), "Missing path in " + name);
    const summary = detail.querySelector("summary");
    if (!summary.parentElement.open) summary.click();
    const prompt = await wait("preview " + name, () =>
      detail.querySelector(".wfPreview pre"),
    );
    assert(
      prompt.textContent.includes("Expertise: " + expertise),
      "Missing role for " + name,
    );
    assert(
      prompt.textContent.includes("Task: " + (i === 1 ? change : task)),
      "Wrong task for " + name,
    );
  }
  await send(update);
  await inspect();
  await wait("new workflow revision", () =>
    one(".wfHead")?.textContent.includes("v2"),
  );
  const fix = await wait(
    "selected fix",
    () =>
      one('.wfDetail[aria-label="Step 4 details"]')?.textContent.includes(
        actor + " · v2",
      ) && one(".wfDetail"),
  );
  assert(!fix.querySelector(".wfPreview pre"), "Old role is still visible");
  fix.querySelector("summary").click();
  await wait("updated prompt", () =>
    fix.querySelector(".wfPreview pre")?.textContent.includes(upgraded),
  );
  await send(revoke);
  await inspect();
  await wait("permission change", () =>
    one(".wfDetail [role=alert]")?.textContent.includes("excludes this file"),
  );
  assert(!one(".wfDetail .wfPreview"), "Disallowed draft still has a prompt");
  const permitted = one('.wf button[aria-label^="Step 3:"]');
  permitted.scrollIntoView({ block: "nearest", inline: "center" });
  permitted.click();
  const detail = await wait("unchanged access to tests", () =>
    one('.wfDetail[aria-label="Step 3 details"]'),
  );
  assert(
    !detail.querySelector("[role=alert]"),
    "Revocation affected a sibling path",
  );
  assert(detail.querySelector("summary"), "Missing permitted preview");
  return "verified";
}

async function verify(t, webview) {
  const github = [];
  const api = await assistantServer(
    t,
    (req, res) => {
      github.push(req.method + " " + req.url);
      const path = "/repos/" + repo;
      if (req.url === path)
        return res.end(JSON.stringify({ full_name: repo, private: true }));
      if (req.url === path + "/pulls/17")
        return res.end(
          JSON.stringify({
            title: "Test billing change",
            changed_files: 1,
            state: "open",
            draft: false,
            head: { sha: "a".repeat(40), repo: { full_name: repo } },
            base: { sha: "b".repeat(40) },
          }),
        );
      if (req.url === path + "/pulls/17/files?per_page=100")
        return res.end(
          JSON.stringify([
            { filename: "src/Bill.cs", patch: "+return total;" },
          ]),
        );
      res.writeHead(404).end();
    },
    () => ({ answer: true, report: "Local read checked." }),
  );
  arrange(api);
  const input = {
    message,
    follow,
    update,
    upgraded,
    revoke,
    tasks,
    actor,
    change,
    expertise,
    repo,
  };
  if (webview) {
    const { runWindow } = await import("./mac-window.mjs");
    await runWindow(api, exercise, input);
  } else {
    const browser = await chromium.launch({ channel: "chrome" });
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
    await page.goto(api.origin);
    try {
      assert.equal(await page.evaluate(exercise, input), "verified");
    } finally {
      await page.screenshot({ path: "target/identity-workflow.png" });
    }
  }
  const { projects, agents, runs } = await api.snapshot();
  assert.equal(agents.length, 1);
  assert.equal(projects.length, 1);
  assert.equal(projects[0].repo, repo);
  assert.equal(projects[0].workflow, 2);
  assert.equal(agents[0].version, 2);
  assert.equal(JSON.parse(agents[0].body).expertise, upgraded);
  const { steps } = JSON.parse(projects[0].graph);
  assert.deepEqual(
    steps.map((s) => s.actor),
    tasks.map(() => agents[0].id),
  );
  assert.deepEqual(
    steps.map((s) => s.instructions),
    tasks.map((v, i) => (i === 1 ? change : v[2])),
  );
  assert.deepEqual(
    steps.map((s) => s.agent),
    ["read", "read", "write", "write"],
  );
  assert.deepEqual(
    steps.map((s) => s.path || ""),
    ["", "", ...tasks.slice(2).map((v) => v[3])],
  );
  assert.equal(runs.length, 0);
  assert.deepEqual(
    api.requests.map((payload) => payload.messages[0].content),
    [message, follow, update, revoke],
  );
  assert.equal(assistantData(api.requests[1]).history.at(-1).message, message);
  assert.equal(assistantData(api.requests[1]).scope, "@workspace");
  assert.equal(assistantData(api.requests[2]).scope, repo);
  assert.ok(github.length > 0);
  assert.ok(github.every((request) => request === "GET /repos/" + repo));
  assert.deepEqual(JSON.parse(projects[0].draftPaths), ["tests/"]);
  assert.equal(projects[0].draftVersion, 2);
  assert.ok(steps.every((s) => s.identity.config.expertise === upgraded));
  await api.call("workflows/preview", { repo, step: steps[3] }, 403);
  const trial = (step, version) =>
    api.call(
      "step-trials",
      {
        repo,
        step,
        version,
        number: 17,
        key: "identity-test-" + step + version,
        approve: true,
      },
      200,
    );
  const refused = await trial("fix", 2);
  const blocked = await api.snapshot();
  assert.equal(blocked.runs.find((r) => r.id === refused.id).state, "Blocked");
  assert.ok(blocked.problems.some((p) => p.code === "draft-access"));
  assert.equal(api.requests.length, 4);
  const untouched = github.length;
  // Read trials use their pinned settings even after the library changes.
  for (const [step, version, role, task] of [
    ["security", 1, expertise, tasks[0][2]],
    ["performance", 2, upgraded, change],
  ]) {
    const { id } = await trial(step, version);
    let result;
    for (let i = 0; i < 100; i++) {
      result = (await api.snapshot()).runs.find((r) => r.id === id);
      if (["Done", "Blocked"].includes(result.state)) break;
      await new Promise((resolve) => setTimeout(resolve, 70));
    }
    assert.equal(result.state, "Done", result.result);
    const call = api.requests.at(-1);
    assert.ok(call.system.includes("Expertise: " + role + "\nTask: " + task));
    assert.equal(call.model, "fixture");
  }
  assert.equal(api.requests.length, 6);
  assert.equal((await api.snapshot()).runs.length, 3);
  assert.ok(github.length > untouched);
  assert.ok(github.every((request) => request.startsWith("GET ")));
}
test("P21/P22 · one agent, four tasks and a draft revision in Chrome", (t) =>
  verify(t, false));
if (process.env.MERGEYARD_TEST_WEBVIEW === "1")
  test("P21/P22 · same workflow inside the Mac WebView", (t) =>
    verify(t, true));
