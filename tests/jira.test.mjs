// Labeled issues of a local Jira site start work and hear about it.
import test from "node:test";
import assert from "node:assert/strict";
import { acceptHeld, addAgent } from "./fixture.mjs";
import { assistantData, assistantServer } from "./assistant-fixture.mjs";
import { workspace, repo } from "./slack-fixture.mjs";
import { issue, jira, saved } from "./jira-fixture.mjs";

const trigger = {
  on: "jira",
  id: "jira",
  entry: "ask",
  project: "APP",
  label: "ready-for-dev",
};
const ask = {
  id: "ask",
  name: "Ask",
  type: "approval",
  instructions: "Secret plan?",
};

async function setup(t, env = saved) {
  const f = await workspace(t, {
    MERGEYARD_GITHUB_WRITE_TOKEN: "write-token",
    MERGEYARD_FIXTURE_SCAN_SECONDS: "1",
    ...env,
  });
  const site = jira();
  f.mock.files = { "export.js": "old" };
  f.mock.other = site.answer;
  const { sql } = f.api;
  const save = (triggers, steps = [ask], version = 0) =>
    f.call("workflows", {
      repo,
      version,
      flow: { entry: "", triggers, steps },
    });
  const baseline = (value) =>
    f.until(() => sql("SELECT baseline FROM trigger_watch") === value);
  const connect = async (values, state = "checked") => {
    const res = await f.api.post(
      "/api/v1/connections/check",
      { service: "jira", values },
      f.cookie,
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.state, state, JSON.stringify(body));
    return body.message;
  };
  const texts = () => site.said.map((c) => c.body);
  return { ...f, site, sql, save, baseline, connect, texts };
}

test("An issue becomes a draft pull request and hears about it", async (t) => {
  const f = await setup(t);
  const { site, api, cookie, mock, until, save, sql, texts } = f;
  const actor = await addAgent(api, cookie);
  site.issues = [issue(1)];
  site.comments = [
    { author: { accountId: "alan", displayName: "Alan" }, body: "As CSV" },
    { body: "MergeYard started work" },
  ];
  mock.answer = (p) => {
    const ref = p.system.match(/HEAD:refs\/heads\/(\S+)/)?.[1];
    if (!ref) return { answer: true, report: "Fine." };
    const head = { ref, sha: "d".repeat(40), repo: { full_name: repo } };
    mock.pulls = [{ number: 77, state: "open", draft: true, head }];
    return "Opened";
  };
  const rules = [
    { field: "title", op: "equals", value: "Improve exports" },
    { field: "author", op: "equals", value: "Ada Lovelace" },
    { field: "label", op: "equals", value: "Second" },
  ];
  await save(
    [{ ...trigger, entry: "check", component: "Backend" }],
    [
      {
        id: "check",
        name: "Check",
        type: "condition",
        condition: { mode: "all", rules },
        yes: "write",
      },
      {
        id: "write",
        name: "Implement",
        type: "write",
        actor,
        instructions: "Implement the task",
        yes: "review",
      },
      { id: "review", name: "Review", type: "read", actor, publish: true },
    ],
  );
  await f.baseline("[10001]");
  assert.deepEqual((await f.snap()).runs, []);
  assert.equal(
    site.searches[0],
    'project = "APP" AND labels = "ready-for-dev" AND component = "Backend" AND statusCategory != Done ORDER BY created ASC',
  );
  // Another component, another label and a finished issue do not count.
  site.issues.push(
    issue(2, { components: [{ name: "web" }] }),
    issue(3, { labels: ["other"] }),
    issue(4, { status: { statusCategory: { key: "done" } } }),
    issue(42),
  );
  // Every step waits for a first look.
  for (let held = 0; held < 3;)
    if (
      await acceptHeld(
        api,
        cookie,
        (await until((s) => s.runs.some((r) => r.state === "Trial ready")))
          .runs,
      )
    )
      held++;
  const done = await until(
    (s) => s.runs.length === 3 && s.runs.every((r) => r.state === "Done"),
  );
  assert.deepEqual(done.requests, []);
  const { title, body, comments, components, ...source } = done.runs[0].source;
  assert.deepEqual(
    [title, body, comments, components],
    Array(4).fill(undefined),
  );
  assert.equal(source.key, "APP-42");
  assert.equal(source.url, "https://acme.atlassian.net/browse/APP-42");
  const turn = mock.turns[0];
  assert.match(turn.system, /"key" of the Jira issue at the start of the pull/);
  assert.doesNotMatch(turn.system, /Words of the reporter|Slack/);
  const { jiraIssue } = JSON.parse(turn.messages[0].content);
  assert.equal(jiraIssue.body, "Words of the reporter");
  assert.match(jiraIssue.comments, /^Alan · .*\nAs CSV$/);
  assert.equal(jiraIssue.startedFrom, "main");
  await until(() => texts().some((x) => x.includes("/pull/77")));
  assert.equal(texts()[0], "MergeYard started work on this issue in org/repo.");
  assert.match(texts().at(-1), /^Draft PR #77 is open for review/);
  assert(texts().every((x) => !x.includes("complete")));
  assert(site.said.every((c) => c.issue === "10042"));
  assert.deepEqual(site.said[0].properties[1], {
    key: "sd.public.comment",
    value: { internal: true },
  });
  assert.deepEqual(mock.posted, []);
  await f.call("projects/delete", { repo });
  for (const table of ["request_sources", "trigger_watch", "request_notes"])
    assert.equal(sql("SELECT count(*) FROM " + table), "0");
  assert.equal(sql("PRAGMA foreign_key_check"), "");
});

test("A lost sign-in or project never makes old issues look new", async (t) => {
  const f = await setup(t);
  const { site, until, save, sql } = f;
  site.page = 1;
  site.issues = [issue(1), issue(2)];
  await save([trigger]);
  await f.baseline("[10001,10002]");
  const problem = async (text) => {
    const s = await until((s) =>
      s.problems.some((p) => p.code === "jira" && text.test(p.detail)),
    );
    const info = s.projects.find((p) => p.repo === repo).triggerInfo[0];
    assert.match(info.problem, text);
    assert.equal(sql("SELECT baseline FROM trigger_watch"), "[10001,10002]");
  };
  const solved = () => until((s) => !s.problems.length);
  site.token = "a new one";
  await problem(/not accept the saved token/);
  site.token = saved.MERGEYARD_JIRA_TOKEN;
  await solved();
  const { projects } = site;
  site.projects = {};
  await problem(/shows no project APP/);
  site.projects = projects;
  await solved();
  assert.equal(sql("SELECT count(*) FROM requests"), "0");
  await save([{ ...trigger, component: "gone" }], [ask], 1);
  await until((s) =>
    s.problems.some((p) => /no component gone/.test(p.detail)),
  );
  assert.equal(sql("SELECT baseline IS NULL FROM trigger_watch"), "1");
});

test("An issue starts once, waits in Jira's words and can start again", async (t) => {
  const f = await setup(t);
  const { site, until, save, sql, call, texts } = f;
  await save([trigger]);
  await f.baseline("[]");
  site.issues = [issue(5)];
  let s = await until((s) => s.runs[0]?.state === "Awaiting approval");
  await until(() => texts().length === 2);
  // The question itself stays in MergeYard.
  assert.equal(texts()[1], "“Ask” waits for an approval in MergeYard.");
  // The label goes and comes back.
  site.issues = [];
  await f.baseline("[]");
  site.issues = [issue(5)];
  await f.baseline("[10005]");
  assert.equal(sql("SELECT count(*) FROM requests"), "1");
  await call("runs/" + s.runs[0].id + "/cancel", {});
  s = await until((s) => s.runs[0].canRestart);
  // It lost the label meanwhile.
  site.issues = [issue(5, { labels: [] })];
  await call("starts/1/retry", {}, 409);
  site.issues = [issue(5, { summary: "Changed" })];
  await call("starts/1/retry", {});
  s = await until((s) => s.runs.length === 2);
  assert.equal(s.runs[0].title, "Changed");
});

test("An issue that lost its label before the start qualifies again", async (t) => {
  const f = await setup(t);
  const { site, until, save, sql } = f;
  await save([trigger]);
  await f.baseline("[]");
  // The search still knows the label, the issue itself does not have it.
  site.issues = [issue(6)];
  const { answer } = site;
  let stale = true;
  f.mock.other = (req, res, raw) => {
    if (stale && /\/issue\/10006(\?|$)/.test(req.url)) {
      res.end(JSON.stringify(issue(6, { labels: [] })));
      return true;
    }
    return answer(req, res, raw);
  };
  await until(
    () =>
      sql("SELECT count(*)>0 FROM request_work WHERE state='Ended'") === "1",
  );
  assert.equal(sql("SELECT count(*) FROM runs"), "0");
  assert.deepEqual(site.said, []);
  stale = false;
  const s = await until((s) => s.runs.length === 1);
  assert.equal(s.runs[0].source.key, "APP-6");
});

test("Comments arrive once, also when an answer is lost or refused", async (t) => {
  const f = await setup(t);
  const { site, until, save, sql, texts } = f;
  await save([trigger]);
  await f.baseline("[]");
  site.refuse = "lost";
  site.issues = [issue(7)];
  await until(() => sql("SELECT count(*) FROM request_notes") === "2");
  await until(
    () =>
      sql("SELECT delivery FROM request_notes WHERE kind='started'") ===
      "Sending",
  );
  sql("UPDATE request_notes SET due=0");
  await until(
    () =>
      sql("SELECT group_concat(DISTINCT delivery) FROM request_notes") ===
      "Delivered",
  );
  assert.equal(texts().length, 2);
  site.refuse = 403;
  site.issues.push(issue(8));
  await until((s) => s.problems.some((p) => p.code === "jira-comments"));
  site.refuse = undefined;
  await until(
    () =>
      sql(
        "SELECT count(*) FROM request_notes WHERE tries>0 AND delivery='Pending'",
      ) !== "0",
  );
  sql("UPDATE request_notes SET due=0 WHERE delivery='Pending'");
  await until(() => texts().length === 4);
  await until((s) => !s.problems.length);
});

test("Jira is checked before it is saved, and work waits without it", async (t) => {
  const f = await setup(t, {});
  const { site, until, save, sql, connect, api, cookie } = f;
  const plan = {
    kind: "workflow",
    flow: { triggers: [trigger], steps: [ask], entry: "" },
  };
  const refused = await f.ask("Start from Jira", [plan], 409).catch((e) => e);
  assert.match(JSON.stringify(refused), /Jira, which is not connected/);
  const wrong = { ...saved, MERGEYARD_JIRA_TOKEN: "wrong" };
  assert.match(await connect(wrong, "rejected"), /email address and API token/);
  assert.match(
    await connect(
      { ...saved, MERGEYARD_JIRA_SITE: "jira.example.com" },
      "rejected",
    ),
    /Jira Cloud site/,
  );
  // This token works only at the common address of Atlassian.
  site.scoped = true;
  await connect(saved);
  const s = await f.snap();
  assert.equal(
    s.connectionChecks.jira.detail,
    "Connected to acme.atlassian.net as MergeYard bot",
  );
  site.issues = [issue(1)];
  await save([trigger]);
  await f.baseline("[10001]");
  const change = async (key, value) =>
    assert.equal(
      (await api.post("/api/v1/connections", { key, value }, cookie)).status,
      204,
    );
  await change("MERGEYARD_JIRA_TOKEN", null);
  await until((s) => s.problems.some((p) => /not connected/.test(p.detail)));
  // The workflow stays and can change around the trigger.
  await save([trigger], [{ ...ask, name: "Other" }], 1);
  site.issues.push(issue(2));
  await connect({ MERGEYARD_JIRA_TOKEN: saved.MERGEYARD_JIRA_TOKEN });
  await until((s) => s.runs.length === 1 && !s.problems.length);
  await until(() => f.texts().length === 2);
  // On another site the same numbers are other issues.
  site.issues.push(issue(3));
  await connect({ MERGEYARD_JIRA_SITE: "other.atlassian.net" });
  await until(
    () => sql("SELECT site FROM jira_site") === "other.atlassian.net",
  );
  await f.baseline("[10001,10002,10003]");
  const runs = Number(sql("SELECT count(*) FROM requests"));
  site.issues.push(issue(4));
  await until(() => Number(sql("SELECT count(*) FROM requests")) === runs + 1);
});

test("Assistant finds the project in Jira and sets the trigger", async (t) => {
  const site = jira();
  const f = await assistantServer(t, undefined, undefined, {}, site.answer);
  const { call, responses, requests } = f;
  await call("projects", { repo });
  let turn = 0;
  const say = async (answer, status = 200) => {
    const message = "Message " + ++turn;
    responses.set(message, answer);
    return call("projects/" + repo + "/assistant", { message }, status);
  };
  await say({ reply: "Hello." });
  assert.doesNotMatch(requests.at(-1).system, /"on":"jira"/);
  await call("connections/check", { service: "jira", values: saved }, 200);
  let asked = false;
  await say(() =>
    asked
      ? { reply: "Done." }
      : ((asked = true),
        { reads: [{ view: "jira" }, { view: "jira", name: "app" }] }),
  );
  assert.match(requests.at(-1).system, /"on":"jira"/);
  assert.deepEqual(
    assistantData(requests.at(-1)).results.map((r) => r.data),
    [
      {
        site: "acme.atlassian.net",
        projects: [{ key: "APP", name: "The APP" }],
        more: false,
      },
      {
        site: "acme.atlassian.net",
        project: "APP",
        components: ["backend", "web"],
      },
    ],
  );
  const flow = { entry: "", triggers: [trigger], steps: [ask] };
  const plan = await say({
    reply: "Please review.",
    actions: [{ kind: "workflow", flow }],
  });
  assert.match(
    JSON.stringify(plan.preview),
    /open Jira issue in APP gets the label ready-for-dev/,
  );
  for (const [change, reason] of [
    [{ project: "app one" }, /by its key/],
    [{ label: "two words" }, /no spaces/],
  ]) {
    const triggers = [{ ...trigger, ...change }];
    const { error } = await say(
      {
        reply: "Please review.",
        actions: [{ kind: "workflow", flow: { ...flow, triggers } }],
      },
      400,
    );
    assert.match(error, reason);
  }
});
