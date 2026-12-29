// The repository that a job works in, made by the real program from a real one.
import test from "node:test";
import assert from "node:assert/strict";
import { agents } from "./agent-fixture.mjs";

const LOOK = `echo "on $(git symbolic-ref -q --short HEAD)"
echo "at $(git rev-parse HEAD)"
echo "heads $(echo $(git for-each-ref --format='%(refname:short)' refs/heads))"
echo "tags $(echo $(git for-each-ref --format='%(refname:short)=%(*objectname)%(objectname)' refs/tags))"
echo "default $(git symbolic-ref -q refs/remotes/origin/HEAD)"
echo "main $(git rev-parse -q --verify refs/heads/main)"
echo "origin $(git config remote.origin.url)"`;
const parse = (out) =>
  Object.fromEntries(
    out
      .trim()
      .split("\n")
      .map((line) => [line.split(" ")[0], line.slice(line.indexOf(" ") + 1)]),
  );

/** A workflow with one step. `run` tries it on a pull request and returns what
 * its job saw. */
async function jobs(t, step, triggers) {
  let seen;
  const api = await agents(t, {
    agent: (turn) => {
      if (turn.out === undefined) return { run: LOOK };
      seen = parse(turn.out);
      return { say: "Done" };
    },
  });
  await api.json("agents", {
    version: 0,
    name: "Developer",
    agent: { model: "default", expertise: "Engineer" },
  });
  const actor = (await api.get("snapshot")).agents[0].id;
  const flow = {
    entry: "step",
    steps: [{ id: "step", name: "Step", instructions: "Look", actor, ...step }],
    ...triggers,
  };
  await api.json("workflows", { repo: "org/repo", version: 0, flow });
  let count = 0;
  const saw = async (id) => {
    const { result } = await api.ended(id);
    assert(seen, "The job did not start: " + result);
    return seen;
  };
  const run = async (number) => {
    seen = undefined;
    await api.json(
      "step-trials",
      {
        key: "source-trial-" + ++count,
        repo: "org/repo",
        number,
        version: 1,
        step: "step",
        approve: true,
      },
      200,
    );
    return saw(count);
  };
  return { api, run, saw };
}

test("a job is on the pull request's branch, with the default branch and the tags", async (t) => {
  const { api, run } = await jobs(t, { type: "read" });
  const main = api.head("main");
  api.git("tag", "v1", main);
  api.git("tag", "old", main);
  const pull = api.github.open("feature");
  const first = await run(pull.number);
  assert.equal(first.on, "feature");
  assert.equal(first.at, api.head("feature"));
  assert.equal(first.heads, "feature main");
  assert.equal(first.main, main);
  assert.equal(first.default, "refs/remotes/origin/main");
  assert.equal(first.origin, "https://github.com/org/repo.git");
  assert.equal(first.tags, `old=${main} v1=${main}`);

  // The next job follows what changed on GitHub since.
  const moved = api.commit("main", { "price.txt": "3\n" });
  api.git("tag", "-f", "v1", moved);
  api.git("tag", "-d", "old");
  api.git("branch", "trunk", moved);
  api.git("symbolic-ref", "HEAD", "refs/heads/trunk");
  const second = await run(pull.number);
  assert.equal(second.on, "feature");
  assert.equal(second.at, first.at);
  assert.equal(second.heads, "feature trunk");
  assert.equal(second.default, "refs/remotes/origin/trunk");
  assert.equal(second.tags, `v1=${moved}`);
});

test("a job runs without its branch where another one has the name", async (t) => {
  const { api, run } = await jobs(t, { type: "read" });
  const pull = api.github.open("feature");
  const sha = api.head("feature");
  assert.equal((await run(pull.number)).on, "feature");
  // The branch is gone, and the default branch is now in the way of its name.
  api.git("branch", "-D", "feature");
  api.git("branch", "feature/next", "main");
  api.git("symbolic-ref", "HEAD", "refs/heads/feature/next");
  const job = await run(pull.number);
  assert.equal(job.on, "");
  assert.equal(job.at, sha);
  assert.equal(job.heads, "feature/next");
});

test("a coding step is on the new branch that it pushes", async (t) => {
  const { api, run } = await jobs(t, { type: "write" });
  const pull = api.github.open("feature");
  const job = await run(pull.number);
  assert.match(job.on, /^mergeyard\/\d+-\w{8}$/);
  assert.equal(job.at, api.head("feature"));
  assert.equal(job.heads, `main ${job.on}`);
});

test("a step that fixes the pull request is on its branch", async (t) => {
  const { api, run } = await jobs(t, { type: "write", pushToBranch: true });
  const pull = api.github.open("feature");
  const job = await run(pull.number);
  assert.equal(job.on, "feature");
  assert.equal(job.at, api.head("feature"));
});

test("a coding step that starts from another branch is on a new one there", async (t) => {
  const { api, run } = await jobs(t, { type: "write", startFrom: "main" });
  const pull = api.github.open("feature");
  const job = await run(pull.number);
  assert.match(job.on, /^mergeyard\/\d+-\w{8}$/);
  assert.equal(job.at, api.head("main"));
});

test("a job after a merge is on the branch that the change went to", async (t) => {
  const { api, saw } = await jobs(
    t,
    { type: "read" },
    { entry: "", merged: [{ branch: "main", entry: "step" }] },
  );
  await api.json("policy", { repo: "org/repo", watch: true });
  await api.wait("first scan", () =>
    Number(api.db("select seeded from policies where repo='org/repo'")),
  );
  const pull = api.github.open("feature");
  api.git("update-ref", "refs/heads/main", api.head("feature"));
  Object.assign(pull, {
    state: "closed",
    merged: true,
    merged_at: new Date(Date.now() + 1000).toISOString(),
    merge_commit_sha: api.head("main"),
  });
  const job = await saw(1);
  assert.equal(job.on, "main");
  assert.equal(job.at, pull.merge_commit_sha);
  assert.equal(job.heads, "main");
});
