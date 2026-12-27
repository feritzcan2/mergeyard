import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { server } from "./fixture.mjs";
import { appGithub, saveApp } from "./github-app-fixture.mjs";

const READ = "MERGEYARD_GITHUB_TOKEN",
  WRITE = "MERGEYARD_GITHUB_WRITE_TOKEN",
  APP = "MERGEYARD_GITHUB_APP";

async function start(t, github, env = {}) {
  const api = await server(t, { MERGEYARD_FIXTURE_URL: github.url, ...env });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const post = async (path, body = {}) => {
    const res = await api.post("/api/v1/" + path, body, cookie);
    return [res.status, await res.json().catch(() => null)];
  };
  const get = async (path) => {
    const res = await fetch(api.origin + "/api/v1/" + path, {
      headers: { cookie },
    });
    const text = await res.text();
    assert.doesNotMatch(text, /PRIVATE KEY|ghs_|client-secret/);
    return [res.status, JSON.parse(text)];
  };
  const snapshot = async () => (await get("snapshot"))[1];
  const sql = (q) =>
    execFileSync(
      "sqlite3",
      [api.options.env.MERGEYARD_HOME + "/mergeyard.db", ".timeout 2000", q],
      { encoding: "utf8" },
    ).trim();
  const wait = async (ready, what) => {
    for (let i = 0; i < 150; i++) {
      if (await ready()) return;
      await delay(60);
    }
    assert.fail(what + ": " + sql("select id,state,result from runs"));
  };
  return { api, cookie, post, get, snapshot, sql, wait };
}
/** Like a browser without a session, on its way to or from GitHub. */
const visit = (api, path, site = "cross-site") =>
  fetch(api.origin + path, { headers: { "sec-fetch-site": site } });
const unescape = (s) =>
  s.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&amp;", "&");

test("GitHub App — an admin creates it on GitHub, installs it and removes it", async (t) => {
  const github = await appGithub(t, ({ path }) =>
    path === "/repos/org/repo/pulls" ? { data: [] } : undefined,
  );
  github.installed = [];
  const { api, post, get, snapshot } = await start(t, github);
  const file = api.options.env.MERGEYARD_HOME + "/" + APP + ".secret";
  assert.equal((await snapshot()).githubApp, null);
  assert.equal((await api.post("/api/v1/github-app", {})).status, 401);
  for (const organization of ["-org", "a--b", "a/b", "a".repeat(40), "é"])
    assert.equal((await post("github-app", { organization }))[0], 400);

  const [status, { page }] = await post("github-app", {
    organization: " org ",
  });
  assert.equal(status, 200);
  const state = page.split("state=")[1];
  // Only the page that GitHub returns to may be opened from another site.
  assert.equal((await visit(api, "/")).status, 403);
  assert.equal((await visit(api, page)).status, 403);
  const opened = await visit(api, page, "none");
  assert.match(
    opened.headers.get("content-security-policy"),
    new RegExp(`form-action ${github.url};`),
  );
  const html = await opened.text();
  assert(
    html.includes(
      `action="${github.url}/organizations/org/settings/apps/new?state=${state}"`,
    ),
  );
  const manifest = JSON.parse(unescape(html.match(/value="([^"]+)"/)[1]));
  assert.equal(manifest.name, "MergeYard org");
  assert.equal(manifest.redirect_url, api.origin + "/github-app/return");
  assert.equal(manifest.public, false);
  assert.equal(manifest.hook_attributes.active, false);
  assert.deepEqual(manifest.default_permissions, github.permissions);

  const back = (code, state) =>
    visit(api, `/github-app/return?code=${code}&state=${state}`);
  assert.equal((await back("good-code", "0".repeat(32))).status, 404);
  assert.equal((await back("..%2Fuser", state)).status, 404);
  assert.deepEqual(github.calls, []);
  const done = await back("good-code", state);
  const text = await done.text();
  assert.equal(done.status, 200, text);
  assert.match(text, /MergeYard &lt;org&gt;/);
  assert.match(text, /github\.com\/apps\/mergeyard-org\/installations\/new/);
  assert.doesNotMatch(text, /PRIVATE KEY|client-secret/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal((await back("good-code", state)).status, 404);
  assert.equal(github.calls.length, 1);

  let now = await snapshot();
  assert.equal(now.githubApp.name, "MergeYard <org>");
  assert.equal(
    now.githubApp.settings,
    "https://github.com/organizations/org/settings/apps/mergeyard-org",
  );
  assert.deepEqual(
    [now.connectionChecks.app.state, now.connectionChecks.app.detail],
    ["warning", "Not installed yet"],
  );
  assert.equal((await post("github-app"))[0], 409);
  // Its key cannot be replaced through the forms for tokens.
  assert.equal((await post("connections", { key: APP, value: "x" }))[0], 400);
  const check = (values = {}) =>
    post("connections/check", { service: "github", values });
  assert.equal((await check({ [APP]: "x" }))[0], 400);

  github.installed = ["org/repo"];
  await post("projects", { repo: "org/repo" });
  await check();
  now = (await snapshot()).connectionChecks;
  assert.deepEqual(
    [now.app.state, now.app.detail],
    ["ok", "Installed for org"],
  );
  assert.deepEqual((await get("repositories"))[1].repositories, [
    { repo: "org/repo", private: true },
  ]);
  await post("projects", { repo: "org/second" });
  await check();
  assert.equal(
    (await snapshot()).connectionChecks.app.detail,
    "Installed for org · No access to org/second",
  );
  github.suspended = true;
  await check();
  assert.match(
    (await snapshot()).connectionChecks.app.detail,
    /^Suspended for org/,
  );
  // An app that no longer works does not keep a token out.
  github.unknown = true;
  await check();
  assert.equal((await snapshot()).connectionChecks.app.state, "rejected");
  assert.equal((await check({ [READ]: "person" }))[1].state, "checked");

  assert.equal((await post("github-app/remove"))[0], 204);
  assert(!existsSync(file));
  assert.equal((await snapshot()).githubApp, null);
  assert.equal((await snapshot()).connectionChecks.app, undefined);
});

test("GitHub App — a device that lost its access cannot finish the creation", async (t) => {
  const github = await appGithub(t);
  const { api, post, sql } = await start(t, github);
  const [, { page }] = await post("github-app");
  sql("UPDATE devices SET revoked=unixepoch()");
  const res = await visit(
    api,
    "/github-app/return?code=good-code&" + page.split("?")[1],
  );
  assert.equal(res.status, 502);
  assert.match(await res.text(), /no longer an administrator/);
  assert(!existsSync(api.options.env.MERGEYARD_HOME + "/" + APP + ".secret"));
});

const sha = "a".repeat(40),
  root = "b".repeat(40),
  blob = "c".repeat(40),
  tip = "d".repeat(40);
const pull = (repo, head = sha) => ({
  number: 7,
  title: "Prices",
  state: "open",
  draft: false,
  changed_files: 1,
  user: { login: "dev" },
  head: { ref: "feature/x", sha: head, repo: { full_name: repo } },
  base: { ref: "main", sha: "base", repo: { default_branch: "main" } },
});
/** One repository whose pull request can receive a commit and a review. */
function repository(repo) {
  const state = { head: sha, reviews: [], lose: false };
  const route = ({ method, path, url, body }) => {
    const part = decodeURIComponent(path.replace("/repos/" + repo, ""));
    const data = (data) => ({ data });
    if (part === "/pulls/7") return data(pull(repo, state.head));
    if (part === "/pulls")
      return data(url.includes("state=open") ? [pull(repo, state.head)] : []);
    if (part === "/git/commits/" + sha) return data({ tree: { sha: root } });
    if (part === "/git/trees/" + root)
      return data({
        tree: [
          { type: "blob", mode: "100644", path: "Index.cs", sha: blob },
          { type: "tree", mode: "040000", path: ".github", sha: root },
        ],
      });
    if (part === "/git/blobs/" + blob)
      return data({ content: Buffer.from("old").toString("base64") });
    if (part === "/git/trees") return data({ sha: root });
    if (part === "/git/commits") return data({ sha: tip });
    if (part === "/git/ref/heads/feature/x")
      return data({ object: { type: "commit", sha: state.head } });
    if (part === "/git/refs/heads/feature/x" && method === "PATCH") {
      state.head = body.sha;
      return data({ object: { sha: body.sha } });
    }
    if (part === "/pulls/7/reviews") {
      if (method === "GET") return data(state.reviews);
      state.reviews.push({ ...body, id: 5, user: { id: 9001 } });
      return state.lose ? { status: 500 } : data({ id: 5 });
    }
  };
  return { state, route };
}
const hash = (s) => createHash("sha256").update(s).digest("hex");
const flow = {
  entry: "r",
  steps: [
    { id: "r", name: "Review", type: "command", instructions: "x", no: "w" },
    { id: "w", name: "Fix", type: "write", instructions: "Fix", yes: "t" },
    { id: "t", name: "Test", type: "command", instructions: "t", yes: "p" },
    { id: "p", name: "Deliver", type: "proposal", pushToBranch: true },
  ],
};
/** A tested change that waits to be pushed. */
const change = (repo, path = "Index.cs") => {
  const draft = JSON.stringify([
    { path, before: "old", after: "new", source: hash("old") },
  ]);
  return `BEGIN;
    INSERT INTO projects VALUES('${repo}',1);
    UPDATE draft_policy SET paths=NULL WHERE repo='${repo}';
    INSERT INTO code_policy(repo,automation) VALUES('${repo}',1);
    INSERT INTO workflows VALUES('${repo}',1,'${JSON.stringify(flow)}');
    INSERT INTO seen VALUES('${repo}',7,'${sha}');
    INSERT INTO push_policy VALUES('${repo}',2);
    INSERT INTO policies(repo,enabled,seeded) VALUES('${repo}',1,1);
    INSERT INTO runs(id,repo,number,request,sha,state,result) VALUES
      (4,'${repo}',7,'deliver','${sha}','Awaiting approval','The project setting publishes it');
    INSERT INTO automatic VALUES(4,'base',1,0);
    INSERT INTO drafts VALUES(4,'${draft}');
    INSERT INTO bindings(run,workflow,parent,step) VALUES(4,1,NULL,'p');
    COMMIT;`;
};
const tokens = { [READ]: "person-read", [WRITE]: "person-write" };

test("GitHub App — it reads and pushes with its own tokens, limited to the repository and the task", async (t) => {
  const { state, route } = repository("org/repo");
  const github = await appGithub(t, route);
  const { api, sql, wait } = await start(t, github, tokens);
  saveApp(api);
  sql(change("org/repo"));
  await wait(() => sql("select state from runs where id=4") === "Done", "push");
  assert.equal(state.head, tip);
  const used = github.calls.filter((c) =>
    c.path.startsWith("/repos/org/repo/"),
  );
  assert(!used.some((c) => c.token?.startsWith("person")));
  const writes = used.filter((c) => c.method !== "GET");
  assert.deepEqual(
    writes.map((c) => c.method),
    ["POST", "POST", "PATCH"],
  );
  for (const { token } of writes)
    assert.deepEqual(github.tokens.get(token), {
      repositories: ["repo"],
      permissions: {
        metadata: "read",
        contents: "write",
        pull_requests: "write",
      },
    });
  const polled = used.find((c) => c.path === "/repos/org/repo/pulls");
  assert.deepEqual(github.tokens.get(polled.token), {
    repositories: ["repo"],
    permissions: {
      metadata: "read",
      contents: "read",
      pull_requests: "read",
      deployments: "read",
    },
  });
  // Tokens are used again instead of asking for one per request.
  assert.equal(github.tokens.size, 2);
});

test("GitHub App — a repository without it uses the saved tokens", async (t) => {
  const { state, route } = repository("other/repo");
  const github = await appGithub(t, route);
  const { api, sql, wait } = await start(t, github, tokens);
  saveApp(api);
  sql(change("other/repo"));
  await wait(() => sql("select state from runs where id=4") === "Done", "push");
  assert.equal(state.head, tip);
  const used = github.calls.filter(
    (c) =>
      c.path.startsWith("/repos/other/repo/") &&
      !c.path.endsWith("/installation"),
  );
  assert.deepEqual([...new Set(used.map((c) => c.token))].sort(), [
    "person-read",
    "person-write",
  ]);
  assert.equal(github.tokens.size, 0);
});

test("GitHub App — a suspended or damaged app stops the work instead of using a person's token", async (t) => {
  const { state, route } = repository("org/repo");
  const github = await appGithub(t, route);
  const { api, sql, get, snapshot } = await start(t, github, tokens);
  const pulls = () => get("projects/org/repo/pulls");
  saveApp(api);
  github.suspended = true;
  sql(change("org/repo"));
  await delay(1500);
  assert.equal(sql("select state from runs where id=4"), "Awaiting approval");
  saveApp(api, { key: "damaged" });
  assert.equal((await pulls())[0], 502);
  saveApp(api, { id: "damaged" });
  assert.deepEqual((await snapshot()).githubApp, { unreadable: true });
  assert.equal((await pulls())[0], 502);
  assert.equal(state.head, sha);
  assert(!github.calls.some((c) => c.token?.startsWith("person")));
});

test("GitHub App — workflow files need a permission of their own", async (t) => {
  const { state, route } = repository("org/repo");
  const github = await appGithub(t, route);
  const { api, sql, wait, post } = await start(t, github);
  saveApp(api);
  sql(change("org/repo", ".github/workflows/ci.yml"));
  await wait(
    () => sql("select state from runs where id=4") === "Blocked",
    "blocked",
  );
  assert.match(
    sql("select result from runs where id=4"),
    /may not change workflow files.*sent no writes/,
  );
  assert.equal(state.head, sha);
  assert(!github.calls.some((c) => c.path.startsWith("/repos/") && c.body));

  // The owner grants it on GitHub. A check looks at the installation again.
  github.permissions = { ...github.permissions, workflows: "write" };
  await post("connections/check", { service: "github", values: {} });
  assert.equal((await post("runs/4/decision", { decision: "lookup" }))[0], 204);
  await wait(
    () => sql("select state from runs where id=4") !== "Publishing",
    "lookup",
  );
  assert.equal(
    (await post("runs/4/decision", { decision: "retry-proposal" }))[0],
    204,
  );
  await wait(
    () => [...github.tokens.values()].some((v) => v.permissions?.workflows),
    "token with the new permission",
  );
});

test("GitHub App — a review is published as its bot and found again after a lost answer", async (t) => {
  const { state, route } = repository("org/repo");
  const github = await appGithub(t, route);
  const { api, sql, wait, get } = await start(t, github);
  saveApp(api);
  state.lose = true;
  sql(`BEGIN;
    INSERT INTO projects VALUES('org/repo',1);
    INSERT INTO workflows VALUES('org/repo',1,'${JSON.stringify(flow)}');
    INSERT INTO seen VALUES('org/repo',7,'${sha}');
    INSERT INTO policies(repo,enabled,seeded) VALUES('org/repo',1,1);
    INSERT INTO runs(id,repo,number,request,sha,state,result) VALUES
      (4,'org/repo',7,'review','${sha}','Done','Looks good');
    INSERT INTO automatic VALUES(4,'base',1,1);
    INSERT INTO effects(run,marker,state) VALUES(4,'<!-- mark -->','Pending');
    COMMIT;`);
  const effect = () => sql("select state from effects where run=4");
  await wait(() => effect() === "Published", "review");
  assert.equal(sql("select actor from senders where run=4"), "9001");
  assert.equal(state.reviews.length, 1);
  assert(!github.calls.some((c) => c.path === "/user"));

  // GitHub can end a token early. The next request asks for a new one.
  const pulls = async () => (await get("projects/org/repo/pulls"))[0];
  assert.equal(await pulls(), 200);
  github.tokens.clear();
  await pulls();
  assert.equal(await pulls(), 200);
});
