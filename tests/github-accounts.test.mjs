import test from "node:test";
import assert from "node:assert/strict";
import { chmod, readFile, stat, writeFile } from "node:fs/promises";
import { start } from "./github-accounts-fixture.mjs";

const READ = "MERGEYARD_GITHUB_TOKEN",
  WRITE = "MERGEYARD_GITHUB_WRITE_TOKEN";
test("GitHub accounts — each project works only as the account it chose", async (t) => {
  const { api, state, post, get, file, accounts } = await start(t);
  await post("connections/check", {
    service: "github",
    values: { [READ]: "read-work" },
  });
  for (const repo of ["work/api", "home/shop", "home/blog"])
    await post("projects", { repo }, 204);

  assert.equal(
    (await api.post("/api/v1/github-accounts", { read: "read-home" })).status,
    401,
  );
  await post("github-accounts", {}, 400);
  await post("github-accounts", { read: "has space" }, 400);
  await post("github-accounts", { id: "unknown" }, 409);
  assert.equal(
    (await post("github-accounts", { read: "bad" })).state,
    "rejected",
  );
  // Both tokens belong to one account.
  assert.match(
    (
      await post("github-accounts", {
        read: "read-home",
        write: "write-work",
      })
    ).message,
    /belongs to work-user, not to home-user/,
  );
  assert.deepEqual(await accounts(), []);

  const { id } = await post("github-accounts", {
    read: "read-home",
    write: "write-home",
  });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const choose = (account, repos, status = 204) =>
    post("github-projects", { repos, account }, status);
  await choose(id, ["no/project"], 400);
  await choose(id, [], 400);
  await choose("unknown", ["home/shop"], 409);
  await choose(id, ["home/shop"]);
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
  });
  await choose(second.id, ["home/shop", "home/blog"]);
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
    await choose(null, ["home/shop"], 409);
    await post("github-projects/check", {}, 409);
  };
  await chmod(file, 0o644);
  await stopped();
  assert.equal(await readFile(file, "utf8"), text);
  await chmod(file, 0o600);
  await writeFile(file, "");
  await stopped();
  await writeFile(file, "damaged");
  await stopped();
  await writeFile(file, text);
  assert.deepEqual(await used("home/shop"), ["read-home"]);

  await choose(null, ["home/shop"]);
  assert.deepEqual(await used("home/shop"), ["read-work"]);
  await post("github-accounts/remove", { id: second.id }, 204);
  assert.deepEqual(await used("home/blog"), ["read-work"]);
});

test("GitHub accounts — a project shows what its account may do, and which one could do more", async (t) => {
  const { state, post, get } = await start(t);
  const save = (values) =>
    post("connections/check", { service: "github", values });
  await save({ [READ]: "read-work", [WRITE]: "write-work" });
  for (const repo of ["work/api", "home/shop", "home/blog"])
    await post("projects", { repo }, 204);
  // The default account may read this one, but not push to it.
  state.open = ["home/shop"];
  const known = async () => (await get("snapshot")).githubAccess;
  const check = async (repos) => {
    await post("github-projects/check", { repos }, 204);
    const { projects } = await known();
    return Object.fromEntries(
      Object.entries(projects).map(([repo, p]) => [repo, [p.access, p.better]]),
    );
  };
  assert.deepEqual((await known()).projects, {});
  assert.deepEqual(await check(), {
    "work/api": ["ready", null],
    "home/shop": ["refused", null],
    "home/blog": ["closed", null],
  });
  assert.equal((await known()).login, "work-user");

  const { id } = await post("github-accounts", {
    read: "read-home",
    write: "write-home",
  });
  // The new account may be the better one. What was ready stays known.
  assert.deepEqual(Object.keys((await known()).projects), ["work/api"]);
  assert.deepEqual(await check(["home/shop", "home/blog"]), {
    "work/api": ["ready", null],
    "home/shop": ["refused", id],
    "home/blog": ["closed", id],
  });
  await post(
    "github-projects",
    { repos: ["home/shop", "home/blog", "work/api"], account: id },
    204,
  );
  assert.deepEqual((await known()).projects, {});
  assert.deepEqual(await check(), {
    "work/api": ["closed", ""],
    "home/shop": ["ready", null],
    "home/blog": ["ready", null],
  });

  const access = async (write) => {
    await post("github-accounts", { id, write });
    return (await check(["home/shop"]))["home/shop"][0];
  };
  assert.equal(await access("write-home-weak"), "refused");
  assert.equal(await access("write-home-fine"), "unconfirmed");
  assert.equal(await access(""), "reads");
  state.down = true;
  assert.deepEqual((await check(["home/shop"]))["home/shop"], [
    "unknown",
    null,
  ]);
  state.down = false;
  // Another default token is another default account.
  await save({ [READ]: "read-home", [WRITE]: null });
  assert.equal((await known()).login, "home-user");
  assert(!state.calls.some(([path]) => !/^\/(user|repos\/)/.test(path)));
});

test("GitHub accounts — a check that a new choice overtook does not hide the newer result", async (t) => {
  const { state, post, get } = await start(t);
  await post("connections/check", {
    service: "github",
    values: { [READ]: "read-work", [WRITE]: "write-work" },
  });
  await post("projects", { repo: "home/shop" }, 204);
  const { id } = await post("github-accounts", {
    read: "read-home",
    write: "write-home",
  });
  let release, held;
  const reached = new Promise((resolve) => (held = resolve));
  const gate = new Promise((resolve) => (release = resolve));
  state.hold = (path, token) => {
    if (path !== "/repos/home/shop/pulls" || token !== "read-work") return;
    held();
    return gate;
  };
  const old = post("github-projects/check", {}, 204);
  await reached;
  await post("github-projects", { repos: ["home/shop"], account: id }, 204);
  await post("github-projects/check", {}, 204);
  const access = async () =>
    (await get("snapshot")).githubAccess.projects["home/shop"]?.access;
  assert.equal(await access(), "ready");
  release();
  await old;
  assert.equal(await access(), "ready");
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
