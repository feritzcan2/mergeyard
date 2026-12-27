import test from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agents } from "./agent-fixture.mjs";

const READ = {
  metadata: "read",
  contents: "read",
  pull_requests: "read",
  deployments: "read",
};
const REVIEW = { metadata: "read", contents: "read", pull_requests: "write" };
const WRITE = { metadata: "read", contents: "write", pull_requests: "write" };
const REMOTE = "https://github.com/org/repo.git";

async function project(api, steps, version = 0) {
  if (!version)
    await api.json("agents", {
      version: 0,
      name: "Developer",
      agent: { model: "default", expertise: "Engineer" },
    });
  const actor = (await api.get("snapshot")).agents[0].id;
  await api.json("workflows", {
    repo: "org/repo",
    version,
    flow: {
      entry: steps[0].id,
      steps: steps.map((s) =>
        ["read", "write"].includes(s.type) ? { ...s, actor } : s,
      ),
    },
  });
}
/** Monitors the project. The first scan only remembers what is open. */
async function watch(api) {
  await api.json("policy", { repo: "org/repo", watch: true });
  await api.wait("first scan", () =>
    Number(api.db("select seeded from policies where repo='org/repo'")),
  );
}
const trial = (api, step, number = 7) =>
  api.json(
    "step-trials",
    {
      key: "trial-" + step,
      repo: "org/repo",
      number,
      version: 1,
      step,
      approve: true,
    },
    200,
  );
/** The branch that the server gave this step. */
const place = (turn) => turn.system.match(/HEAD:refs\/heads\/(\S+)/)[1];
const limits = (api, token) => api.app.tokens.get(token)?.permissions;
const fix = { id: "fix", name: "Fix", type: "write", instructions: "Fix it" };

test("a coding step pushes with the credential of its job", async (t) => {
  let out;
  const api = await agents(t, {
    agent: (turn) => {
      if (turn.out === undefined)
        return {
          run: `echo "$GH_TOKEN $GITHUB_TOKEN"
            grep -rl "$GH_TOKEN" . && echo "It is in the repository"
            echo 12 > price.txt
            git commit -qam "Fix the price"
            git log -1 --format="%an <%ae> %cn"
            git push -q ${REMOTE} HEAD:refs/heads/${place(turn)} 2>&1
            gh pr create ${place(turn)} feature
            echo; gh pr`,
        };
      out = turn.out;
      return { say: "Pushed with " + turn.out };
    },
  });
  await project(api, [fix]);
  await watch(api);
  api.github.open("feature");
  const run = await api.ended(1);
  const [first, author, opened, gh] = out.trim().split("\n");
  assert.equal(opened, "201");
  const [token, same] = first.split(" ");
  assert.deepEqual(limits(api, token), WRITE);
  assert.deepEqual(api.app.tokens.get(token).repositories, ["repo"]);
  assert.equal(same, token);
  // The commits belong to the account that pushes, not to the computer's user.
  const bot = "mergeyard-org[bot]";
  assert.equal(
    author,
    `${bot} <9001+${bot}@users.noreply.github.com> ${bot}`,
    out,
  );
  assert.equal(gh, `gh ${token} ${token}`);
  assert.deepEqual(api.github.pushes, [token]);
  assert.equal(api.git("show", run.branch + ":price.txt"), "12");
  // What the agent printed is kept without the token.
  assert.match(run.result, /Pushed with \[redacted\]/);
  const kept = api.db("select title,body from agent_activity");
  assert.match(kept, /\[redacted\]/);
  assert.doesNotMatch(kept + JSON.stringify(run), /ghs_/);
});

test("a credential that ends is replaced while the job still works", async (t) => {
  const seen = [];
  // Time passes for the job.
  const age = `sed -i.old 's/"fetched":[0-9]*/"fetched":1/' ../github.json`;
  const api = await agents(t, {
    agent: (turn) => {
      if (turn.out === undefined) return { run: 'echo "$GH_TOKEN"' };
      seen.push(turn.out.trim());
      if (seen.length === 1) {
        // GitHub no longer accepts what the job started with.
        api.app.tokens.delete(seen[0]);
        return { run: age };
      }
      if (seen.length === 2) return { run: 'echo "$GH_TOKEN"' };
      if (seen.length === 3)
        return {
          run: `${age}; git push -q ${REMOTE} HEAD:refs/heads/late 2>&1; ${age}; gh pr`,
        };
      seen.length = 4;
      return { say: "Done" };
    },
  });
  // Too short to be handed out twice.
  api.app.minutes = 35;
  await project(api, [fix]);
  await watch(api);
  api.github.open("feature");
  await api.ended(1);
  const [old, , current, gh] = seen;
  assert.notEqual(current, old);
  assert.deepEqual(limits(api, current), WRITE);
  assert.equal(api.github.pushes.length, 1, gh);
  const used = [old, current, api.github.pushes[0], gh.split(" ")[1]];
  assert.equal(new Set(used).size, 4);
  assert.equal(api.head("late"), api.head("feature"));
});

test("a token of another account stays out of the run, also after that account is gone", async (t) => {
  const age = `sed -i.old 's/"fetched":[0-9]*/"fetched":1/' ../github.json`;
  const print = 'echo "now=$GH_TOKEN"';
  const seen = [];
  const api = await agents(t, {
    agent: (turn) => {
      const file = join(
        api.options.env.MERGEYARD_HOME,
        "MERGEYARD_GITHUB_ACCOUNTS.secret",
      );
      if (turn.out === undefined) {
        // The project moves to another account while its job runs.
        const account = { id: "a", name: "Other", user: 5, login: "other" };
        account.read = "account-read-token";
        account.write = "account-write-token";
        account.repos = ["org/repo"];
        writeFileSync(file, JSON.stringify([account]), { mode: 0o600 });
        return { run: age };
      }
      seen.push(turn.out.trim());
      if (seen.length === 1) return { run: print };
      if (seen.length === 2) {
        // The job still has the token of the removed account.
        rmSync(file);
        return { run: print };
      }
      return { say: "Done with " + turn.out };
    },
  });
  await project(api, [fix]);
  await watch(api);
  api.github.open("feature");
  const run = await api.ended(1);
  assert.deepEqual(seen.slice(1, 3), Array(2).fill("now=account-write-token"));
  const kept = api.db("select title,body from agent_activity");
  assert.match(kept, /now=\[redacted\]/);
  assert.doesNotMatch(kept + JSON.stringify(run), /account-(read|write)/);
});

test("each job gets the access that its step needs", async (t) => {
  let out;
  const api = await agents(t, {
    agent: (turn) => {
      if (turn.out === undefined)
        return {
          run: `echo "$GH_TOKEN"; git push ${REMOTE} HEAD:refs/heads/denied 2>&1`,
        };
      out = turn.out;
      return turn.system.includes("Look closely")
        ? { say: JSON.stringify({ answer: false, report: "Not fine" }) }
        : { say: "Nothing to do" };
    },
  });
  const used = () => {
    assert.match(out, /403/);
    return limits(api, out.split("\n")[0]);
  };
  const review = {
    id: "review",
    name: "Review",
    type: "read",
    instructions: "Look closely",
    yes: "check",
    no: "fix",
  };
  const check = { id: "check", name: "Check", type: "command" };
  check.instructions = "env";
  await project(api, [{ ...review, publish: true }, check, fix]);
  api.github.open("feature");
  await watch(api);
  // A trial never writes, also while automation is on.
  await trial(api, "fix");
  await api.ended(1);
  assert.deepEqual(used(), READ);
  await trial(api, "check");
  const checked = await api.ended(2);
  assert.match(checked.result, /GH_TOKEN=\[redacted\]/);
  assert.doesNotMatch(checked.result, /computer-secret|owner-token|ghs_/);

  api.commit("second", { "second.txt": "2\n" }, "main");
  api.github.open("second");
  await api.ended(3);
  assert.deepEqual(used(), REVIEW);
  // A review that posts nothing gets nothing to write with.
  await project(api, [review, check, fix], 1);
  api.commit("third", { "third.txt": "3\n" }, "main");
  api.github.open("third");
  await api.ended(4);
  assert.deepEqual(used(), READ);
  assert.deepEqual(api.github.pushes, []);
});

test("without a credential the computer uses its own sign-in", async (t) => {
  const api = await agents(t, { settings: { app: false } });
  api.github.open("feature");
  await project(api, [
    {
      id: "check",
      name: "Check",
      type: "command",
      instructions:
        'cat note.txt; echo "own=$GITHUB_TOKEN"; git config user.name; ls ..',
    },
  ]);
  await trial(api, "check");
  const run = await api.ended(1);
  assert.equal(run.state, "Done", run.result);
  assert.match(run.result, /^new\nown=computer-secret\nOwner\n/);
  assert.doesNotMatch(run.result, /github\.json/);
});

test("the computer fetches with its own sign-in what the given token cannot read", async (t) => {
  // GitHub's Git does not accept this token.
  const env = { MERGEYARD_GITHUB_TOKEN: "outdated" };
  const api = await agents(t, { settings: { app: false }, env });
  api.github.open("feature");
  await project(api, [
    {
      id: "check",
      name: "Check",
      type: "command",
      instructions: "cat note.txt; ls ..",
    },
  ]);
  await trial(api, "check");
  const run = await api.ended(1);
  assert.equal(run.state, "Done", run.result);
  assert.match(run.result, /^new\n[^]*github\.json/);
});

test("only the job's own repository uses the credential of the job", async (t) => {
  const api = await agents(t, {});
  api.github.open("feature");
  await project(api, [
    {
      id: "check",
      name: "Check",
      type: "command",
      instructions: [
        `url=$(git ls-remote --get-url ${REMOTE})`,
        "ask() { printf 'url=%s\\n\\n' \"$1\" | git credential fill 2>/dev/null | sed -n 's/^password=//p' || true; }",
        'mine=$(ask "$url")',
        'if [ -n "$mine" ] && [ "$mine" != owner-token ]; then echo repo=job; fi',
        // A build fetches what it depends on with the computer's own sign-in.
        'if [ "$(ask "${url%/org/repo.git}/org/other.git")" = owner-token ]; then echo other=own; fi',
      ].join("\n"),
    },
  ]);
  await trial(api, "check");
  const run = await api.ended(1);
  assert.match(run.result, /repo=job\nother=own\n/, run.result);
});
