import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmod, readFile, stat, writeFile } from "node:fs/promises";
import { server } from "./fixture.mjs";

const READ = "MERGEYARD_GITHUB_TOKEN";
// Each token sees only the repositories of its own account.
const users = {
  work: { id: 1, login: "work-user", repos: ["work/api"] },
  home: { id: 2, login: "home-user", repos: ["home/shop", "home/blog"] },
};
async function start(t) {
  const state = { calls: [], dead: new Set(), down: false };
  const github = createServer((req, res) => {
    req.resume();
    const token = (req.headers.authorization ?? "").replace("Bearer ", "");
    const { pathname } = new URL(req.url, "http://localhost");
    state.calls.push([pathname, token]);
    const answer = (status, body) =>
      res.writeHead(status).end(JSON.stringify(body));
    if (state.down) return answer(503, {});
    const user = users[token.split("-")[1]];
    if (!user || state.dead.has(token)) return answer(401, {});
    if (pathname === "/user") return answer(200, user);
    if (pathname === "/user/repos")
      return answer(
        200,
        user.repos.map((full_name) => ({ full_name, private: true })),
      );
    const repo = pathname.match(/^\/repos\/([^/]+\/[^/]+)/)?.[1];
    if (!user.repos.includes(repo)) return answer(404, {});
    answer(200, []);
  });
  await new Promise((resolve) => github.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    github.close();
    github.closeAllConnections();
  });
  const api = await server(
    t,
    { MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + github.address().port },
    false,
  );
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const post = async (path, body, status = 200) => {
    const res = await api.post("/api/v1/" + path, body, cookie);
    const text = await res.text();
    assert.equal(res.status, status, text);
    assert.doesNotMatch(text, /(read|write)-(work|home)/);
    return text && text.startsWith("{") ? JSON.parse(text) : text;
  };
  const get = async (path) => {
    const res = await fetch(api.origin + "/api/v1/" + path, {
      headers: { cookie },
    });
    const text = await res.text();
    assert.doesNotMatch(text, /(read|write)-(work|home)/);
    return JSON.parse(text);
  };
  const file =
    api.options.env.MERGEYARD_HOME + "/MERGEYARD_GITHUB_ACCOUNTS.secret";
  return {
    api,
    state,
    post,
    get,
    file,
    accounts: async () => (await get("snapshot")).githubAccounts,
  };
}

test("GitHub accounts — each project works only as the account it chose", async (t) => {
  const { api, state, post, get, file, accounts } = await start(t);
  await post("connections/check", {
    service: "github",
    values: { [READ]: "read-work" },
  });
  for (const repo of ["work/api", "home/shop", "home/blog"])
    await post("projects", { repo }, 204);
  await post("connections/check", { service: "github" });
  assert.match(
    (await get("snapshot")).connectionChecks.read.detail,
    /home\/blog, home\/shop/,
  );

  assert.equal(
    (await api.post("/api/v1/github-accounts", { read: "read-home" })).status,
    401,
  );
  await post("github-accounts", {}, 400);
  await post("github-accounts", { read: "has space" }, 400);
  await post(
    "github-accounts",
    { read: "read-home", repos: ["no/project"] },
    400,
  );
  await post("github-accounts", { id: "unknown" }, 409);
  assert.equal(
    (await post("github-accounts", { read: "bad" })).state,
    "rejected",
  );
  // Both tokens belong to one account.
  assert.match(
    (await post("github-accounts", { read: "read-home", write: "write-work" }))
      .message,
    /belongs to work-user, not to home-user/,
  );
  assert.deepEqual(await accounts(), []);

  const { id } = await post("github-accounts", {
    read: "read-home",
    write: "write-home",
    repos: ["home/shop"],
  });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const [saved] = await accounts();
  assert.deepEqual(
    [
      saved.name,
      saved.writes,
      saved.repos,
      saved.checks.read.state,
      saved.checks.publish.state,
    ],
    ["home-user", true, ["home/shop"], "ok", "ok"],
  );
  // The old warning named a project that has left. The next one does not.
  assert.equal((await get("snapshot")).connectionChecks.read, undefined);
  await post("connections/check", { service: "github" });
  assert.match(
    (await get("snapshot")).connectionChecks.read.detail,
    /Cannot read pull requests in home\/blog$/,
  );

  const used = async (repo) => {
    state.calls.length = 0;
    await get("projects/" + repo + "/pulls").catch(() => {});
    const mine = state.calls.filter(([path]) =>
      path.startsWith("/repos/" + repo),
    );
    assert(mine.length);
    return [...new Set(mine.map(([, token]) => token))];
  };
  assert.deepEqual(await used("home/shop"), ["read-home"]);
  assert.deepEqual(await used("work/api"), ["read-work"]);
  // A token that stops working never hands the project to the default one.
  state.dead.add("read-home");
  assert.deepEqual(await used("home/shop"), ["read-home"]);
  await post("github-accounts", { id });
  assert.equal((await accounts())[0].checks.read.state, "rejected");
  state.dead.clear();

  // A replacement has to be the same account, and failure keeps the old one.
  assert.equal(
    (await post("github-accounts", { id, read: "read-work" })).state,
    "rejected",
  );
  state.down = true;
  assert.equal(
    (await post("github-accounts", { id, read: "read-home" })).state,
    "unavailable",
  );
  state.down = false;
  assert.equal(JSON.parse(await readFile(file, "utf8"))[0].read, "read-home");

  // The same person can have a token for each organization, under another name.
  await post("github-accounts", { read: "read-home" }, 409);
  const second = await post("github-accounts", {
    read: "read-home",
    name: "Second",
    repos: ["home/shop", "home/blog"],
  });
  assert.deepEqual(
    (await accounts()).map((a) => a.repos),
    [[], ["home/blog", "home/shop"]],
  );
  await post("github-accounts", { id, write: "" });
  assert.equal((await accounts())[0].writes, false);

  // A file that is there but cannot be used stops the work. It never counts as
  // "no accounts", and adding one does not replace what it holds.
  const text = await readFile(file, "utf8");
  const stopped = async () => {
    assert.equal(await accounts(), null);
    state.calls.length = 0;
    await get("projects/home/shop/pulls").catch(() => {});
    assert(!state.calls.some(([path]) => path.startsWith("/repos/")));
    await post("github-accounts", { read: "read-home", name: "New" }, 409);
  };
  await chmod(file, 0o644);
  await stopped();
  assert.equal(await readFile(file, "utf8"), text);
  await chmod(file, 0o600);
  await writeFile(file, "");
  await stopped();
  await writeFile(file, text);
  assert.deepEqual(await used("home/shop"), ["read-home"]);

  await post("github-accounts/remove", { id: second.id }, 204);
  assert.deepEqual(await used("home/shop"), ["read-work"]);
  await writeFile(file, "damaged");
  await chmod(file, 0o600);
  await stopped();
});

test("GitHub accounts — a new project uses the account that lists its repository", async (t) => {
  const { state, post, get, accounts } = await start(t);
  await post("connections/check", {
    service: "github",
    values: { [READ]: "read-work" },
  });
  const { id } = await post("github-accounts", { read: "read-home" });
  const account = { id, name: "home-user" };
  const { repositories, failed } = await get("repositories");
  assert.deepEqual(failed, []);
  assert.deepEqual(repositories, [
    { repo: "work/api", private: true },
    { repo: "home/shop", private: true, account },
    { repo: "home/blog", private: true, account },
  ]);
  const setup = { name: "Shop", repo: "home/shop", account: id };
  await post("projects/setup", setup, 204);
  await post("projects/setup", setup, 204);
  assert.deepEqual((await accounts())[0].repos, ["home/shop"]);
  // One dead account does not hide what the others can list.
  state.dead.add("read-home");
  const rest = await get("repositories");
  assert.deepEqual([rest.repositories.length, rest.failed], [1, ["home-user"]]);
});
