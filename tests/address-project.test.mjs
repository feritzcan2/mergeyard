// A project whose repository is on a private Git server, from the first look at
// a folder to the branch that an agent pushed. Only the agent is a stand-in.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { PATH, schedule, SECRET, start } from "./address-fixture.mjs";

test(
  "a folder becomes a project, and an agent pushes a branch without any pull request",
  { timeout: 90000 },
  async (t) => {
    const s = await start(t, ({ system, out }) => {
      if (out !== undefined) return { say: "Raised the price. " + out };
      const branch = /HEAD:refs\/heads\/(\S+)/.exec(system)?.[1];
      return {
        run: `if grep -q 1 price.txt; then echo 2 > price.txt; else echo new > note.txt; fi; git add -A; git commit -qm "Work"; git push -q origin HEAD:refs/heads/${branch}; echo code $?`,
      };
    });
    const list = await s.post(
      "folders",
      { computer: "local", path: join(s.dir, "projects") },
      200,
    );
    assert.deepEqual(
      list.folders.map((f) => [f.name, f.git]),
      [["app", true]],
    );
    const chosen = await s.post(
      "folders",
      { computer: "local", path: list.folders[0].path },
      200,
    );
    assert.equal(chosen.url, s.base + PATH);
    assert.deepEqual(chosen.way.at(-1), { name: "app", path: chosen.path });
    assert.equal(chosen.way.at(-2).name, "projects");

    // Through a tunnel the window would open where nobody sees it.
    const ask = { computer: "local", ask: true };
    const headers = {
      cookie: s.cookie,
      "Content-Type": "application/json",
      Origin: "https://mergeyard.example.com",
      Host: "mergeyard.example.com",
    };
    const away = await new Promise((done, fail) => {
      const to = { method: "POST", headers };
      request(s.api.origin + "/api/v1/folders", to, (res) => {
        res.resume();
        done(res.statusCode);
      })
        .on("error", fail)
        .end(JSON.stringify(ask));
    });
    assert.ok(away >= 400 && away < 500, "status " + away);

    const add = { name: "App", address: chosen.url, computer: "local" };
    const refused = await s.post("projects/address", add, 409);
    assert.match(refused.error, /Sign in to it once with Git/);
    const wrong = { username: "ana", secret: "not-the-word" };
    const { error } = await s.post(
      "projects/address",
      { ...add, login: wrong },
      409,
    );
    assert.match(error, /with the sign-in that it was given/);
    assert.doesNotMatch(error, /not-the-word/);
    assert.deepEqual((await s.snapshot()).projects, []);
    const login = { username: "ana", secret: SECRET };
    const { repo } = await s.post("projects/address", { ...add, login }, 200);
    await s.post("projects/address", { ...add, login }, 409);
    const [project] = (await s.snapshot()).projects;
    assert.equal(project.name, "App");
    assert.equal(project.branch, "main");
    assert.deepEqual(project.source, {
      url: chosen.url,
      username: "ana",
      lend: true,
    });
    assert.doesNotMatch(JSON.stringify(await s.snapshot()), new RegExp(SECRET));

    const flow = {
      entry: "",
      merged: [],
      triggers: [schedule],
      steps: s.steps,
    };
    const pulls = await s.post(
      "workflows",
      { repo, version: 0, flow: { ...flow, entry: "code" } },
      400,
    );
    assert.match(pulls.error, /does not see its pull requests/);
    await s.post("workflows", { repo, version: 0, flow });
    await s.post("projects/first-results", { repo, always: true });
    await s.post("schedules/daily/run", {
      repo,
      version: 1,
      key: randomUUID(),
    });
    const runs = await s.wait(
      "work",
      ({ runs }) =>
        runs.length === 3 &&
        runs.every((r) => ["Done", "Blocked"].includes(r.state)) &&
        runs,
    );
    assert.deepEqual(
      runs.map((r) => [r.step, r.state, r.answer]).sort(),
      [
        ["code", "Done", 1],
        ["polish", "Done", 1],
        ["test", "Done", 1],
      ],
      JSON.stringify(runs),
    );
    const branch = runs.find((r) => r.step === "code").branch;
    assert.match(branch, /^mergeyard\//);
    assert.equal(s.inRemote("show", branch + ":price.txt"), "2");
    // Nobody told Git on this computer who they are.
    assert.equal(s.inRemote("log", "-1", "--format=%an", branch), "MergeYard");
    assert.equal(s.inRemote("show", "main:price.txt"), "1");
    // The second coding step went on with the branch of the first.
    assert.equal(s.inRemote("show", branch + ":note.txt"), "new");
    assert.equal(
      s.inRemote("branch", "--format=%(refname:short)").split("\n").length,
      2,
    );
    assert.match(s.turns[0].system, /do not open a pull request/);
    assert.doesNotMatch(
      s.turns[0].system,
      /gh"|GH_TOKEN|open one draft pull request/,
    );
    // Neither the code nor its sign-in has anything to do with GitHub.
    assert.deepEqual(
      s.strangers.filter((url) => url.includes("/repos/")),
      [],
    );

    // Another sign-in has to work before it counts.
    await s.post("projects/source", { repo, login: wrong, lend: true }, 409);
    assert.equal((await s.snapshot()).projects[0].source.username, "ana");
    await s.post("projects/source", { repo, lend: false });
    const secrets = () =>
      readdirSync(s.api.options.env.MERGEYARD_HOME).filter((f) =>
        f.startsWith("SOURCE_"),
      );
    assert.equal(secrets().length, 1);
    await s.post("projects/delete", { repo });
    assert.deepEqual(secrets(), []);
  },
);

test(
  "an agent without a lent sign-in cannot push, and the run says why",
  { timeout: 90000 },
  async (t) => {
    const s = await start(t, ({ system, prompt, out }) => {
      if (out !== undefined || /looked at the repository/.test(prompt))
        return { say: "The Git server refused the push." };
      const branch = /HEAD:refs\/heads\/(\S+)/.exec(system)?.[1];
      return {
        run: `echo 2 > price.txt; git commit -qam x; git push -q origin HEAD:refs/heads/${branch}; echo code $?`,
      };
    });
    const login = { username: "ana", secret: SECRET };
    const { repo } = await s.post(
      "projects/address",
      {
        name: "App",
        address: s.base + PATH,
        computer: "local",
        login,
        lend: false,
      },
      200,
    );
    await s.post("workflows", {
      repo,
      version: 0,
      flow: {
        entry: "",
        merged: [],
        triggers: [schedule],
        steps: [{ ...s.steps[0], yes: null }],
      },
    });
    await s.post("projects/first-results", { repo, always: true });
    await s.post("schedules/daily/run", {
      repo,
      version: 1,
      key: randomUUID(),
    });
    const run = await s.wait("work", ({ runs }) =>
      runs.find((r) => ["Done", "Blocked"].includes(r.state)),
    );
    assert.equal(run.answer, 0);
    assert.match(run.result, /Nothing was published/);
    assert.ok(
      s.turns.some((turn) =>
        /Let agents push with this sign-in/.test(turn.prompt),
      ),
    );
    assert.equal(s.inRemote("branch", "--format=%(refname:short)"), "main");
  },
);

test(
  "new commits on a branch start the work, and what the agent pushes does not",
  { timeout: 90000 },
  async (t) => {
    const s = await start(t, ({ system, out }) => {
      if (out !== undefined) return { say: "Wrote a note. " + out };
      const branch = /HEAD:refs\/heads\/(\S+)/.exec(system)?.[1];
      return {
        run: `echo note > note.txt; git add .; git commit -qm Note; git push -q origin HEAD:refs/heads/${branch}; echo code $?`,
      };
    });
    const { repo } = await s.post(
      "projects/address",
      {
        name: "App",
        address: s.base + PATH,
        computer: "local",
        login: { username: "ana", secret: SECRET },
      },
      200,
    );
    const flow = {
      entry: "",
      merged: [],
      triggers: [{ on: "branch", id: "new", entry: "code", branch: "main" }],
      steps: [{ ...s.steps[0], yes: null }],
    };
    const elsewhere = {
      ...flow,
      steps: [{ ...flow.steps[0], startFrom: "release" }],
    };
    const refused = { repo, version: 0, flow: elsewhere };
    assert.match(
      (await s.post("workflows", refused, 400)).error,
      /is about that branch/,
    );
    await s.post("workflows", { repo, version: 0, flow });
    await s.post("projects/first-results", { repo, always: true });
    const baseline = () =>
      s.sql("SELECT coalesce(baseline,'') FROM trigger_watch");
    const first = s.inRemote("rev-parse", "main");
    await s.wait("first look", () => baseline() === first);
    assert.deepEqual((await s.snapshot()).runs, []);

    const second = s.commit("price.txt", "3\n");
    const run = await s.wait("work", ({ runs }) =>
      runs.find((r) => r.state === "Done"),
    );
    assert.equal(run.sha, second);
    assert.deepEqual(
      [run.source.kind, run.source.branch, run.source.before, run.source.sha],
      ["branch", "main", first, second],
    );
    assert.equal(s.inRemote("show", run.branch + ":price.txt"), "3");
    assert.match(s.turns[0].system, /New commits on the branch/);
    assert.match(s.turns[0].prompt, new RegExp(first));
    assert.match(s.turns[0].system, /people will merge it into main/);
    // Two more looks see the pushed branch and start nothing.
    await delay(2500);
    assert.equal((await s.snapshot()).runs.length, 1);
  },
);

test(
  "a commit of somebody else does not count as the agent's work",
  { timeout: 90000 },
  async (t) => {
    let first;
    const s = await start(t, ({ system, prompt, out }) => {
      const branch = /HEAD:refs\/heads\/(\S+)/.exec(system)?.[1];
      if (out !== undefined || /looked at the repository/.test(prompt))
        return { say: "Finished." };
      if (first) {
        s.commit("theirs.txt", "theirs\n", branch);
        return { say: "Nothing had to change." };
      }
      first = true;
      return {
        run: `echo 2 > price.txt; git commit -qam Work; git push -q origin HEAD:refs/heads/${branch}`,
      };
    });
    const login = { username: "ana", secret: SECRET };
    const add = { name: "App", address: s.base + PATH, computer: "local" };
    const { repo } = await s.post("projects/address", { ...add, login }, 200);
    const [code] = s.steps;
    const polish = { ...code, id: "polish", name: "Polish", yes: null };
    await s.post("workflows", {
      repo,
      version: 0,
      flow: {
        entry: "",
        merged: [],
        triggers: [schedule],
        steps: [{ ...code, yes: "polish" }, polish],
      },
    });
    await s.post("projects/first-results", { repo, always: true });
    const key = randomUUID();
    await s.post("schedules/daily/run", { repo, version: 1, key });
    const run = await s.wait("work", ({ runs }) =>
      runs.find((r) => r.step === "polish" && r.state === "Blocked"),
    );
    assert.match(run.result, /not part of what you have checked out/);
  },
);
