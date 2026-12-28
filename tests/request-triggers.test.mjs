// Real queue, workers and first-result gates against local GitHub and Slack.
import test from "node:test";
import assert from "node:assert/strict";
import { acceptHeld, addAgent } from "./fixture.mjs";
import { workspace, repo } from "./slack-fixture.mjs";

const schedule = {
  on: "schedule",
  id: "night",
  time: "02:30",
  zone: "Europe/Berlin",
  entry: "check",
};
const issue = {
  on: "issue",
  id: "ready",
  label: "ready-for-dev",
  entry: "check",
};
const item = (number) => ({
  id: 1000 + number,
  number,
  title: "Improve exports",
  body: "Words supplied by the reporter",
  html_url: "https://github.com/" + repo + "/issues/" + number,
  labels: [{ name: "Ready-for-Dev" }, { name: "Second" }],
  user: { login: "ada" },
  state: "open",
});

async function setup(t) {
  const f = await workspace(t, { MERGEYARD_GITHUB_WRITE_TOKEN: "write-token" });
  const { mock, api, call, until } = f;
  mock.files = { "export.js": "old" };
  const state = {
    items: [],
    pages: [],
    labels: [],
    get: item,
    denied: 0,
    open: [],
    failed: false,
  };
  mock.other = (req, res) => {
    const url = new URL(req.url, "http://local");
    const path = url.pathname.slice(("/repos/" + repo).length);
    if (path === "/issues") {
      const page = Number(url.searchParams.get("page"));
      state.pages.push(page);
      const label = url.searchParams.get("labels");
      state.labels.push(label);
      if (page === state.denied && label === "second")
        res.writeHead(403).end("{}");
      else
        res.end(
          JSON.stringify(state.items.slice((page - 1) * 100, page * 100)),
        );
      return true;
    }
    if (path.startsWith("/issues/")) {
      const n = Number(path.split("/").at(-1));
      res.end(JSON.stringify(state.get(n)));
      return true;
    }
    if (path === "/pulls" && !url.searchParams.has("head")) {
      if (state.failed) res.writeHead(503).end("{}");
      else res.end(JSON.stringify(state.open));
      return true;
    }
  };
  const save = (triggers, steps, version = 0) =>
    call("workflows", { repo, version, flow: { entry: "", triggers, steps } });
  const seeded = () =>
    until(
      () =>
        api.sql(
          "SELECT count(*) FROM trigger_watch WHERE baseline IS NULL AND due IS NULL",
        ) === "0",
    );
  return { ...f, state, save, seeded, sql: api.sql };
}

for (const trigger of [schedule, issue])
  test(
    trigger.on +
      " work keeps local reports, opens a draft and reviews that draft without Slack",
    async (t) => {
      const { state, api, cookie, mock, until, call, save, seeded, sql } =
        await setup(t);
      const actor = await addAgent(api, cookie);
      const rules = [
        { field: "head", op: "equals", value: "main" },
        { field: "base", op: "equals", value: "main" },
      ];
      if (trigger === issue)
        rules.push(
          { field: "title", op: "equals", value: "Improve exports" },
          { field: "author", op: "equals", value: "ada" },
          { field: "label", op: "equals", value: "Second" },
        );
      const steps = [
        {
          id: "check",
          name: "Check",
          type: "condition",
          condition: { mode: "all", rules },
          yes: "plan",
        },
        {
          id: "plan",
          name: "Plan",
          type: "read",
          actor,
          publish: true,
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
      ];
      mock.answer = (p) => {
        const ref = p.system.match(/HEAD:refs\/heads\/(\S+)/)?.[1];
        if (!ref) return { answer: true, report: "Nothing else to do." };
        const head = { ref, sha: "d".repeat(40), repo: { full_name: repo } };
        mock.pulls = [{ number: 77, state: "open", draft: true, head }];
        return "Opened";
      };
      await save([trigger], steps);
      await seeded();
      if (trigger === schedule) sql("UPDATE trigger_watch SET due=1");
      else {
        state.get = (n) => ({
          ...item(n),
          body: "Edited after polling",
          title: "Changed",
        });
        state.items = [item(42)];
      }
      for (const step of steps) {
        const s = await until((s) =>
          s.runs.some((r) => r.state === "Trial ready"),
        );
        assert.equal(s.runs[0].step, step.id);
        assert.deepEqual(s.requests, []);
        assert.equal(s.runs[0].number, -1);
        assert.equal(s.runs[0].source.triggerId, trigger.id);
        if (step.id === "plan") {
          assert.match(mock.turns.at(-1).system, /Do not write to GitHub/);
          assert.match(s.runs[0].result, /Nothing else/);
        }
        if (step.id === "write") {
          assert.equal(s.runs[0].pull, 77);
          const turn = mock.turns.at(-1);
          const prompt = JSON.parse(turn.messages[0].content);
          assert.equal(prompt[trigger.on].startedFrom, "main");
          assert(!prompt.slackRequest);
          if (trigger === issue) {
            assert.deepEqual(s.runs[0].source, {
              kind: "issue",
              triggerId: "ready",
              id: 1042,
              number: 42,
              url: item(42).html_url,
            });
            assert.match(turn.system, /Closes #42/);
            assert.doesNotMatch(turn.system, /Words supplied/);
            assert.equal(prompt.issue.body, item(42).body);
          } else assert(s.runs[0].source.due > 0);
        }
        if (step.id === "review")
          assert.match(
            mock.turns.at(-1).system,
            /one review on pull request #77/,
          );
        await acceptHeld(api, cookie, s.runs);
      }
      await until((s) => s.runs.every((r) => r.state === "Done"));
      assert.equal(sql("SELECT count(*) FROM request_notes"), "0");
      assert.deepEqual(
        api.computer.ops
          .filter((op) => op.op === "open")
          .map((op) => op.pass?.token),
        ["github-token", "write-token", "write-token"],
      );
      assert.deepEqual(mock.posted, []);
      if (trigger === schedule) {
        // A changed time gives a distinct occurrence on the same schedule.
        await save([{ ...schedule, time: "10:17" }], steps, 1);
        state.failed = true;
        sql("UPDATE trigger_watch SET due=1");
        await until((s) =>
          s.problems.some((p) => p.code === "trigger-start-2"),
        );
        await call("slack/requests/2/retry", { revision: 0 }, 409);
        state.failed = false;
        state.open = mock.pulls;
        await call("starts/2/retry", {});
        const skipped = await until((s) => s.runs[0].state === "Skipped");
        assert.equal(skipped.runs[0].number, -2);
        assert.match(skipped.runs[0].result, /#77.*still open/);
        assert.deepEqual(skipped.problems, []);
        assert.equal(mock.turns.length, 3);
      }
      await call("projects/delete", { repo });
      for (const table of [
        "request_sources",
        "trigger_watch",
        "requests",
        "request_work",
      ])
        assert.equal(sql("SELECT count(*) FROM " + table), "0");
      assert.equal(sql("PRAGMA foreign_key_check"), "");
    },
  );

test("An incomplete scan seeds nothing, and one issue starts only the first matching trigger once", async (t) => {
  const { state, sql, until, save, seeded, snap } = await setup(t);
  const other = { ...issue, id: "other", label: "second", entry: "other" };
  state.items = [
    ...Array.from({ length: 100 }, (_, i) => ({
      ...item(i + 100),
      pull_request: {},
    })),
    item(1),
  ];
  state.denied = 2;
  await save(
    [issue, other],
    ["check", "other"].map((id) => ({
      id,
      name: id,
      type: "approval",
      instructions: "Go?",
    })),
  );
  const denied = await until(
    (s) =>
      s.problems.some((p) => p.code === "issues") &&
      s.projects.find((p) => p.repo === repo).seeded,
  );
  assert.match(denied.problems[0].detail, /Issues read/);
  assert.deepEqual(state.labels.slice(0, 4), [
    "ready-for-dev",
    "ready-for-dev",
    "second",
    "second",
  ]);
  assert.match(denied.problems[0].detail, /refused/);
  assert.equal(denied.projects.find((p) => p.repo === repo).error, null);
  assert.equal(
    sql("SELECT count(*) FROM trigger_watch WHERE baseline IS NOT NULL"),
    "0",
  );
  state.denied = 0;
  await seeded();
  assert.deepEqual((await snap()).runs, []);
  assert.deepEqual(state.pages.slice(0, 2), [1, 2]);
  assert.equal(
    sql("SELECT group_concat(baseline) FROM trigger_watch"),
    "[1001],[1001]",
  );
  state.items.push(item(2), item(2), item(3), item(4));
  state.get = (n) => {
    if (n === 3 || n === 4)
      state.items = state.items.filter((i) => i.number !== n);
    return n === 3
      ? { ...item(n), state: "closed" }
      : n === 4
        ? { ...item(n), labels: [] }
        : item(n);
  };
  const s = await until(
    (s) =>
      s.runs.length === 1 &&
      sql("SELECT count(*) FROM request_work WHERE state='Ended'") === "2",
  );
  assert.equal(s.runs[0].step, "check");
  assert.equal(s.runs[0].source.number, 2);
  assert.equal(s.runs[0].state, "Awaiting approval");
  assert.deepEqual(s.problems, []);
  state.items = [];
  await until(
    () => sql("SELECT baseline FROM trigger_watch WHERE id='ready'") === "[]",
  );
  state.items = [item(2)];
  await until(
    () =>
      sql("SELECT baseline FROM trigger_watch WHERE id='ready'") === "[1002]",
  );
  assert.equal(sql("SELECT count(*) FROM requests"), "3");
  assert.equal(sql("SELECT count(*) FROM runs"), "1");
  assert.equal(sql("SELECT count(*) FROM request_notes"), "0");
  state.get = item;
  state.items.push({ ...item(3), user: null });
  const retried = await until((s) => s.runs.length === 2);
  assert.equal(retried.runs[0].source.number, 3);
  assert.equal(sql("SELECT author FROM requests WHERE id=4"), "");
});

test("Only a stopped or finished issue without a draft can start again, using the current text", async (t) => {
  const { state, call, save, seeded, until, sql } = await setup(t);
  await save(
    [issue],
    [
      {
        id: "check",
        name: "Check",
        type: "approval",
        instructions: "Approve?",
      },
    ],
  );
  await seeded();
  state.items = [item(42)];
  const ready = async (n) =>
    (
      await until(
        (s) => s.runs.length === n && s.runs[0].state === "Awaiting approval",
      )
    ).runs[0];
  const first = await ready(1);
  const retry = "starts/1/retry";
  await call(retry, {}, 409);
  await call("runs/" + first.id + "/cancel", {});
  const stopped = async () =>
    await until((s) =>
      s.problems.some((p) => p.code === "trigger-start-1" && p.run),
    );
  await stopped();
  state.get = (n) => ({ ...item(n), state: "closed" });
  assert.match((await call(retry, {}, 409)).error, /closed/);
  state.get = (n) => ({ ...item(n), labels: [] });
  assert.match((await call(retry, {}, 409)).error, /label/);
  state.get = (n) => ({ ...item(n), title: "Updated", body: "New details" });
  await call(retry, {});
  assert.equal((await ready(2)).title, "Updated");
  assert.equal(
    sql("SELECT json_extract(snapshot,'$.body') FROM request_sources"),
    "New details",
  );
  await call("policy", { repo, watch: false });
  await call("policy", { repo, watch: true });
  await stopped();
  await call(retry, {});
  const third = await ready(3);
  await call("runs/" + third.id + "/answer", {
    sha: third.sha,
    yes: false,
    always: false,
  });
  await until((s) => s.runs[0].state === "Done" && s.runs[0].canRestart);
  await call(retry, {});
  const last = await ready(4);
  await call("runs/" + last.id + "/cancel", {});
  sql(
    "INSERT INTO published(run,repo,number,branch,target,start,email,tip,remote,open) SELECT id,repo,number,'implementation','main',sha,'',sha,98,0 FROM runs WHERE id=" +
      last.id,
  );
  await call(retry, {}, 409);
  assert.equal(sql("SELECT count(*) FROM requests"), "1");
});

test("Assistant keeps trigger order, rewires both entries, prunes private steps and reviews replacement", async (t) => {
  const { propose, apply, data, snap } = await setup(t);
  const gate = (id, yes = null) => ({
    id,
    name: "Check " + id,
    type: "approval",
    instructions: "Approve?",
    yes,
  });
  const base = { entry: "shared", steps: [gate("shared")] };
  const workflow = (flow) => ({ kind: "workflow", flow });
  const set = (trigger) => ({ kind: "setTrigger", trigger });
  const remove = (id) => ({ kind: "removeTrigger", id });
  const graph = async () =>
    JSON.parse((await snap()).projects.find((p) => p.repo === repo).graph);
  const first = await propose(
    workflow({
      ...base,
      triggers: [schedule, issue],
      steps: [gate("check", "shared"), ...base.steps],
    }),
  );
  const [night, ready] = first.impact.triggerInfo;
  assert.match(
    night.description,
    /Every day at 02:30 \(Europe\/Berlin\), next on \w+ \d+ \w+, 0[23]:30/,
  );
  assert(night.next > 0);
  assert.equal(
    ready.description,
    "When an issue gets the label ready-for-dev. Issues that already have it do not start.",
  );
  await apply(first);
  await apply(
    await propose({ kind: "removeStep", name: "check", keep: "yes" }),
  );
  assert.deepEqual(data().workflow.triggers, [schedule, issue]);
  assert.equal(data().workflow.triggerInfo[0].next, night.next);
  assert.deepEqual(
    (await graph()).triggers.map((t) => t.entry),
    ["shared", "shared"],
  );
  const changed = [
    { ...schedule, entry: "shared", days: ["mon"] },
    { ...issue, entry: "shared", label: "implement" },
  ];
  const edit = await propose(...changed.map(set));
  assert.match(edit.impact.triggerInfo[0].description, /Every Monday/);
  await apply(edit);
  assert.deepEqual((await graph()).triggers, changed);
  const replacement = await propose(workflow(base));
  for (const kind of ["schedule", "issue"])
    assert(
      replacement.impact.warnings.some((w) =>
        w.includes("Remove " + kind + " trigger"),
      ),
    );
  await apply(replacement);
  assert(!(await graph()).triggers);
  await apply(
    await propose(
      { kind: "newStep", step: gate("check", "shared") },
      set(issue),
      set(schedule),
    ),
  );
  await apply(await propose(remove("night")));
  assert.equal((await graph()).steps.length, 2);
  await apply(await propose(remove("ready")));
  assert.deepEqual(
    (await graph()).steps.map((s) => s.id),
    ["shared"],
  );
});
