// Coding agents publish their own work. The server finds it on GitHub.
import test from "node:test";
import assert from "node:assert/strict";
import { agents } from "./agent-fixture.mjs";

const fix = (more) => ({
  id: "fix",
  name: "Fix",
  type: "write",
  instructions: "Fix it",
  ...more,
});
const check = (
  instructions = "git rev-parse HEAD; git branch --show-current; cat price.txt",
) => ({
  id: "check",
  name: "Check",
  type: "command",
  instructions,
});
const answer = (answer) => ({ say: JSON.stringify({ answer, report: "Ok" }) });

/** What the instructions tell the agent about publishing. */
function place({ system }) {
  const branch = system.match(/HEAD:(?:refs\/heads\/)?(\S+)/)?.[1];
  const target = system.match(/pull request from \S+ to (\S+)\. /)?.[1];
  const [, pull, commit] =
    system.match(/one review on pull request #(\d+), for the commit (\w+)/) ??
    [];
  return { branch, target, pull, commit };
}
/** Does the work the way the instructions ask for. The job is already on the
 * branch that it pushes. */
function publish(turn, file = "price.txt") {
  if (turn.out !== undefined) return { say: "Changed " + file };
  const { branch, target } = place(turn);
  const open = target ? ` && gh pr create ${branch} ${target}` : "";
  return {
    run: `[ "$(git branch --show-current)" = ${branch} ] || exit 1; echo $$ >> ${file}; git add -A && git commit -qm Change && git push -q origin HEAD:refs/heads/${branch}${open}`,
  };
}

async function start(t, steps, options, automation = true) {
  const api = await agents(t, options);
  await api.json("agents", {
    version: 0,
    name: "Developer",
    agent: { model: "default", expertise: "Engineer" },
  });
  const actor = (await api.get("snapshot")).agents[0].id;
  await api.json("workflows", {
    repo: "org/repo",
    version: 0,
    flow: {
      entry: steps[0].id,
      steps: steps.map((s) =>
        ["read", "write"].includes(s.type) ? { ...s, actor } : s,
      ),
    },
  });
  if (automation) {
    await api.json("policy", { repo: "org/repo", watch: true });
    await api.wait("first scan", () =>
      Number(api.db("select seeded from policies where repo='org/repo'")),
    );
  }
  /** Tries one step alone on the pull request. Nothing follows it. */
  const trial = (step) =>
    api.json(
      "step-trials",
      {
        key: "trial-" + step,
        repo: "org/repo",
        number: 7,
        version: 1,
        step,
        approve: true,
      },
      200,
    );
  /** Accepts every first result until the runs are as expected. */
  const reach = (what, ready) =>
    api.wait(what, async (runs) => {
      const held = runs.find((r) => r.state === "Trial ready");
      if (held)
        await api.json(`runs/${held.id}/accept-trial`, { sha: held.sha });
      return !held && ready(runs) && runs;
    });
  const done = (count) =>
    reach(
      count + " runs",
      (runs) => runs.length === count && runs.every((r) => r.state === "Done"),
    );
  /** Several scans later nothing else has started. */
  const quiet = async (count) => {
    const scans = () =>
      api.app.calls.filter((c) => c.url.includes("/pulls?state=open&per_page"))
        .length;
    const before = scans();
    await api.wait("scans", () => scans() > before + 3);
    assert.equal((await api.get("snapshot")).runs.length, count);
  };
  return Object.assign(api, { trial, reach, done, quiet });
}

test("an agent opens a draft PR, and the next steps work on its commit", async (t) => {
  const api = await start(
    t,
    [
      fix({ yes: "review" }),
      {
        id: "review",
        name: "Review",
        type: "read",
        publish: true,
        yes: "more",
      },
      { ...fix({ yes: "check" }), id: "more", name: "More" },
      check(),
    ],
    {
      agent: (turn) => {
        if (turn.system.includes("Task: Fix it")) return publish(turn);
        if (turn.out !== undefined) return answer(true);
        const { pull, commit } = place(turn);
        return { run: `gh pr review ${pull} ${commit} Fine` };
      },
    },
  );
  api.github.open("feature");
  const runs = await api.done(4);
  const [checked, more, review, fixed] = runs;
  const [, draft, ...others] = api.github.pulls;
  assert.deepEqual(others, []);
  assert.match(draft.head, /^mergeyard\/7-\w{8}$/);
  assert.deepEqual([draft.base, draft.draft], ["feature", true]);
  assert.deepEqual([fixed.pull, fixed.branch], [8, draft.head]);
  assert.match(
    fixed.result,
    /Pushed \w{7} to mergeyard\/7-\w{8}\. Pull request #8/,
  );
  // The review belongs to the work that it looked at.
  const [posted] = api.github.reviews;
  assert.deepEqual([posted.number, posted.commit_id], [8, fixed.pushed]);
  assert.equal(posted.event, "COMMENT");
  assert.equal(review.answer, 1);
  // The second coding step went on with the same pull request.
  assert.deepEqual([more.pull, more.branch], [8, draft.head]);
  assert.equal(more.pushed, api.head(draft.head));
  assert.equal(api.git("rev-parse", more.pushed + "~1"), fixed.pushed);
  assert.deepEqual(checked.result.split("\n").slice(0, 2), [
    more.pushed,
    draft.head,
  ]);
  // Every push used the credential of its job.
  assert.equal(api.github.pushes.length, 2);
  for (const token of api.github.pushes)
    assert.equal(api.app.tokens.get(token).permissions.contents, "write");
  // The draft PR of a job starts no workflow of its own.
  await api.quiet(4);
});

test("a push to the pull request starts no new workflow, but a person's next commit does", async (t) => {
  const api = await start(
    t,
    [fix({ pushToBranch: true, yes: "check" }), check()],
    { agent: (turn) => publish(turn) },
  );
  api.github.open("feature");
  const [checked, fixed] = await api.done(2);
  const tip = api.head("feature");
  assert.deepEqual([fixed.pushed, fixed.branch], [tip, "feature"]);
  assert.equal(fixed.pull, null);
  assert.equal(checked.sha, tip);
  assert.deepEqual(checked.result.split("\n").slice(0, 2), [tip, "feature"]);
  assert.equal(api.github.pulls.length, 1);
  await api.quiet(2);

  // Three fixes are enough for one pull request.
  for (const n of [2, 3]) {
    api.person("feature", { ["person" + n]: "x\n" });
    await api.done(2 * n);
  }
  api.person("feature", { person4: "x\n" });
  const runs = await api.reach("limit", (runs) => runs.length === 7);
  assert.equal(runs[0].state, "Skipped");
  assert.match(runs[0].result, /already received 3 fixes/);
  assert.equal(api.github.pushes.length, 3);
  assert.equal((await api.get("snapshot")).problems[0].code, "fix-limit-7");
});

test("a trial of a coding step is a dry run and answers No", async (t) => {
  const api = await start(
    t,
    [fix({ yes: "check" }), check()],
    {
      agent: (turn) => {
        assert.match(turn.system, /This is a dry run/);
        return turn.out === undefined
          ? {
              run: "echo 1 > price.txt; git commit -qam x; git push origin HEAD:refs/heads/x 2>&1",
            }
          : { say: turn.out };
      },
    },
    false,
  );
  api.github.open("feature");
  await api.trial("fix");
  const run = await api.ended(1);
  assert.equal(run.answer, 0);
  assert.match(run.result, /403[^]*Nothing was published/);
  assert.deepEqual(api.github.pushes, []);
});

test("an agent that forgot its pull request is reminded once", async (t) => {
  let reminded;
  const api = await start(t, [fix()], {
    agent: (turn) => {
      const { branch, target } = place(turn);
      if (turn.out !== undefined) return { say: "Done" };
      if (!turn.prompt.includes("looked at the repository"))
        return {
          run: `echo 1 > price.txt; git commit -qam x; git push -q origin HEAD:refs/heads/${branch}`,
        };
      reminded = turn.prompt;
      return { run: `gh pr create ${branch} ${target}` };
    },
  });
  api.github.open("feature");
  const [run] = await api.done(1);
  assert.match(reminded, /there is no open pull request from it/);
  assert.equal(run.pull, 8);
  assert.equal(api.github.pushes.length, 1);
});

test("a person's newer commit wins over the work of a job", async (t) => {
  let work;
  const api = await start(t, [fix({ pushToBranch: true })], {
    agent: async (turn) => {
      if (turn.out !== undefined) {
        assert.match(turn.out, /rejected|fetch first/);
        return { say: "Refused" };
      }
      await work?.();
      work = undefined;
      const { branch } = place(turn);
      return {
        run: `echo 1 > price.txt; git commit -qam x; git push origin HEAD:${branch} 2>&1`,
      };
    },
  });
  let newer;
  work = async () => (newer = api.person("feature", { "note.txt": "mine\n" }));
  // The second run has nothing left to argue about.
  api.github.open("feature");
  const old = await api.ended(1);
  assert.equal(old.state, "Superseded", old.result);
  const next = await api.wait("next run", (runs) =>
    runs.find((r) => r.id > 1 && r.sha === newer),
  );
  assert.equal(next.step, "fix");
});

test("the push of a cancelled job still starts no workflow", async (t) => {
  let release;
  const pushed = Promise.withResolvers();
  const api = await start(t, [fix({ pushToBranch: true })], {
    agent: async (turn) => {
      if (turn.out === undefined) return publish(turn);
      pushed.resolve();
      await new Promise((resolve) => (release = resolve));
      return { say: "Too late" };
    },
  });
  t.after(() => release?.());
  api.github.open("feature");
  await pushed.promise;
  await api.json("runs/1/cancel");
  await api.wait("result", () =>
    Number(api.db("select count(*) from published where not open")),
  );
  await api.quiet(1);
  const [run] = (await api.get("snapshot")).runs;
  assert.equal(run.state, "Cancelled");
  assert.equal(run.pushed, api.head("feature"));
});

test("a review step posts its review on the pull request, and only where it may", async (t) => {
  const systems = [];
  const api = await start(
    t,
    [{ id: "review", name: "Review", type: "read", publish: true }],
    {
      agent: (turn) => {
        if (turn.out !== undefined) return answer(false);
        systems.push(turn.system);
        const { pull, commit } = place(turn);
        return pull
          ? { run: `gh pr review ${pull} ${commit} "One finding"` }
          : answer(true);
      },
    },
  );
  api.github.open("feature");
  // The first result is held for the workflow. The review is already there.
  const held = await api.ended(1);
  assert.equal(held.state, "Trial ready");
  const [review] = api.github.reviews;
  assert.deepEqual(
    [review.number, review.commit_id, review.body],
    [7, api.head("feature"), "One finding"],
  );
  const { permissions } = api.app.tokens.get(review.token);
  assert.deepEqual(
    [permissions.contents, permissions.pull_requests],
    ["read", "write"],
  );
  const [run] = await api.done(1);
  assert.equal(run.answer, 0);

  // A trial of the step posts nothing.
  await api.trial("review");
  await api.ended(2);
  assert.match(systems[1], /Do not write to GitHub/);
  assert.equal(api.github.reviews.length, 1);
});

test("a saved token works like the app, under the account that it belongs to", async (t) => {
  const api = await start(
    t,
    [fix({ pushToBranch: true, yes: "check" }), check("env | grep TOKEN")],
    {
      agent: (turn) => publish(turn),
      settings: { app: false },
      env: {
        MERGEYARD_GITHUB_TOKEN: "person-read",
        MERGEYARD_GITHUB_WRITE_TOKEN: "person-write",
      },
      tokens: { "person-read": "read", "person-write": "write" },
    },
  );
  api.github.open("feature");
  const [checked, fixed] = await api.done(2);
  assert.deepEqual(api.github.pushes, ["person-write"]);
  assert.equal(
    api.git("show", "-s", "--format=%an <%ae>", fixed.pushed),
    "octo <7+octo@users.noreply.github.com>",
  );
  assert.match(checked.result, /GH_TOKEN=\[redacted\]/);
  await api.quiet(2);
});

test("a workflow that an administrator starts on an open PR pushes and posts like any other", async (t) => {
  const steps = [
    fix({ pushToBranch: true, yes: "review" }),
    { id: "review", name: "Review", type: "read", publish: true },
  ];
  const agent = (turn) => {
    if (turn.system.includes("Task: Fix it")) return publish(turn);
    if (turn.out !== undefined) return answer(true);
    const { pull, commit } = place(turn);
    return { run: `gh pr review ${pull} ${commit} Fine` };
  };
  const api = await start(t, steps, { agent }, false);
  // The PR is there before automation starts, so no scan starts a run for it.
  api.github.open("feature");
  await api.json("policy", { repo: "org/repo", watch: true });
  await api.wait("first scan", () =>
    Number(api.db("select seeded from policies where repo='org/repo'")),
  );
  await api.quiet(0);
  const old = api.head("feature");
  await api.json(
    "workflow-trials",
    { repo: "org/repo", number: 7, version: 1, key: "started-by-hand" },
    200,
  );
  const [review, fixed] = await api.done(2);
  assert.deepEqual([fixed.answer, review.answer], [1, 1]);
  assert.notEqual(api.head("feature"), old);
  assert.equal(api.github.reviews.length, 1);
  assert.equal(api.github.reviews[0].commit_id, api.head("feature"));
  await api.quiet(2);
});

test("a fix finds an error in the middle of a long output, and its prompt stays short", async (t) => {
  let seen;
  const reason = "not ok 29 The invoice has no total";
  const count = (n) =>
    `awk 'BEGIN { for (i = 0; i < ${n}; i++) print "ok " i }'`;
  const script = `${count(30000)}; echo "${reason}"; ${count(30000)}; exit 10`;
  const api = await start(
    t,
    [
      { ...check(script), yes: null, no: "fix" },
      fix({ yes: "review" }),
      {
        id: "review",
        name: "Review",
        type: "read",
      },
    ],
    {
      agent: (turn) => {
        const folder = turn.prompt.match(/names are in (\S+)\.\n/)?.[1];
        const data = JSON.parse(turn.prompt.slice(turn.prompt.indexOf("\n")));
        if (turn.system.includes("Task: Fix it")) {
          if (turn.out === undefined) {
            seen = { folder, data, size: turn.prompt.length };
            const { file } = data.untrustedStepOutputs[0];
            return {
              run: `grep -n "not ok" ${folder}/${file}; grep -c "" ${folder}/${data.pullRequest.diffFile}; git status --short; echo "$MERGEYARD_JOB"`,
            };
          }
          if (!seen.out) {
            seen.out = turn.out.trim().split("\n");
            return { run: publish({ system: turn.system }).run };
          }
          return { say: "Fixed the total. " + "It took a while. ".repeat(400) };
        }
        if (turn.out === undefined) {
          seen.review = data;
          return { run: `cat ${folder}/${data.otherSteps[1].file}` };
        }
        seen.summary = turn.out;
        return answer(true);
      },
    },
  );
  const files = Array.from({ length: 120 }, (_, i) => ({
    filename: `src/${i}.txt`,
    status: "modified",
    patch: i ? "+" + i : "+" + "x".repeat(40000),
  }));
  api.github.open("feature", "main", { files });
  const [, , checked] = await api.done(3);
  assert.equal(checked.answer, 0);
  // The run page shows the end of the output. The agent can read all of it.
  assert.ok(checked.result.length < 140000);
  assert.ok(!checked.result.includes(reason));
  const [failed] = seen.data.untrustedStepOutputs;
  assert.equal(failed.name, "Check");
  assert.equal(failed.script, script);
  assert.equal(failed.truncated, true);
  assert.ok(!failed.text.includes(reason));
  assert.equal(seen.out[0], "30001:" + reason);
  // Every changed file is named, and the one big patch is in a file.
  const { diff } = seen.data.pullRequest;
  assert.equal(diff.length, 120);
  assert.equal(diff[0].patch, "[too long for here, see diffFile]");
  assert.equal(diff[119].patch, "+119");
  assert.equal(seen.out[1], "360");
  // The files are in the job's folder, where no commit picks them up.
  assert.equal(seen.out.length, 3);
  assert.equal(seen.folder, seen.out[2] + "/given");
  assert.ok(seen.size < 25000, "The prompt has " + seen.size + " characters");
  // The review only learns that these steps ran, and can open what they left.
  assert.deepEqual(seen.review.untrustedStepOutputs, []);
  assert.deepEqual(
    seen.review.otherSteps.map((s) => [s.name, s.answer]),
    [
      ["Check", false],
      ["Fix", true],
    ],
  );
  assert.ok(seen.summary.length > 6000);
  assert.match(seen.summary, /Pushed \w{7} to /);
});
