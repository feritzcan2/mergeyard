import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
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
  assert.deepEqual(manifest.default_permissions, {
    ...github.permissions,
    issues: "read",
  });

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

const tokens = { [READ]: "person-read", [WRITE]: "person-write" };

test("GitHub App — a suspended or damaged app stops the work instead of using a person's token", async (t) => {
  const github = await appGithub(t, ({ path }) =>
    path.endsWith("/pulls") ? { data: [] } : undefined,
  );
  const { api, sql, get, snapshot } = await start(t, github, tokens);
  const pulls = async () => (await get("projects/org/repo/pulls"))[0];
  sql("INSERT INTO projects VALUES('org/repo')");
  saveApp(api);
  github.suspended = true;
  assert.equal(await pulls(), 502);
  saveApp(api, { key: "damaged" });
  assert.equal(await pulls(), 502);
  saveApp(api, { id: "damaged" });
  assert.deepEqual((await snapshot()).githubApp, { unreadable: true });
  assert.equal(await pulls(), 502);
  saveApp(api);
  const file = join(api.options.env.MERGEYARD_HOME, APP + ".secret");
  chmodSync(file, 0o644);
  assert.deepEqual((await snapshot()).githubApp, { unreadable: true });
  assert.equal(await pulls(), 502);
  assert(!github.calls.some((c) => c.token?.startsWith("person")));
});

test("GitHub App — a project tells whether its default account is the app, also when it chose another", async (t) => {
  const github = await appGithub(t, ({ path, limits, token }) => {
    const open = limits || (token === "own" && path.startsWith("/repos/org/a"));
    if (open && path.endsWith("/pulls")) return { data: [] };
  });
  const { api, sql, post, snapshot } = await start(t, github, tokens);
  for (const repo of ["org/repo", "org/a", "org/other"])
    sql(`INSERT INTO projects VALUES('${repo}')`);
  const known = async () => {
    assert.equal((await post("github-projects/check"))[0], 204);
    const { projects } = (await snapshot()).githubAccess;
    return Object.fromEntries(
      Object.entries(projects).map(([repo, p]) => [
        repo,
        [p.access, p.app, p.better],
      ]),
    );
  };
  assert.equal((await known())["org/repo"][1], false);
  saveApp(api);
  assert.deepEqual((await known())["org/repo"], ["ready", true, null]);
  const [, { id }] = await post("github-accounts", { read: "own" });
  await post("github-projects", {
    repos: ["org/repo", "org/a", "org/other"],
    account: id,
  });
  assert.deepEqual(await known(), {
    "org/repo": ["closed", true, ""],
    "org/a": ["reads", false, null],
    "org/other": ["closed", false, null],
  });
  // Without an answer, nobody is named.
  saveApp(api, { id: 4243 });
  assert.equal((await known())["org/a"][1], true);
  saveApp(api);
  github.broken = true;
  assert.equal((await known())["org/a"][1], null);
});

test("GitHub App — a token that GitHub ended early is replaced", async (t) => {
  const github = await appGithub(t, ({ path }) =>
    path.endsWith("/pulls") ? { data: [] } : undefined,
  );
  const { api, sql, get } = await start(t, github, tokens);
  const pulls = async () => (await get("projects/org/repo/pulls"))[0];
  sql("INSERT INTO projects VALUES('org/repo')");
  saveApp(api);
  assert.equal(await pulls(), 200);
  github.tokens.clear();
  await pulls();
  assert.equal(await pulls(), 200);
});

test("An existing installation keeps polling PRs while Issues read awaits approval", async (t) => {
  const github = await appGithub(t, ({ path, limits }) => {
    if (path.endsWith("/pulls") && limits?.permissions.pull_requests === "read")
      return { data: [] };
    if (path.endsWith("/issues") && limits?.permissions.issues === "read")
      return { data: [] };
  });
  const { api, post, wait, sql, snapshot } = await start(t, github);
  saveApp(api);
  const repo = "org/repo";
  assert.equal((await post("projects", { repo }))[0], 204);
  const flow = {
    entry: "work",
    triggers: [{ on: "issue", entry: "work", label: "ready", id: "ready" }],
    steps: [
      { id: "work", type: "approval", name: "Start", instructions: "Go?" },
    ],
  };
  assert.equal((await post("workflows", { repo, version: 0, flow }))[0], 204);
  await wait(async () => {
    const s = await snapshot();
    return s.projects[0].seeded && s.problems.some((p) => p.code === "issues");
  }, "Missing access");
  assert.equal((await snapshot()).projects[0].error, null);
  const missing = (await snapshot()).problems.find((p) => p.code === "issues");
  assert.match(missing.detail, /approve the change/);
  assert.doesNotMatch(missing.detail, /rate limits|saved token/);
  assert([...github.tokens.values()].every((t) => !t.permissions.issues));
  github.permissions.issues = "read";
  await post("connections/check", { service: "github", values: {} });
  await wait(
    () => sql("SELECT baseline FROM trigger_watch") === "[]",
    "First complete issue scan",
  );
  assert(
    [...github.tokens.values()].some((t) => t.permissions.issues === "read"),
  );
  assert.deepEqual((await snapshot()).problems, []);
});
