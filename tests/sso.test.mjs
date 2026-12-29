import { test } from "node:test";
import assert from "node:assert/strict";
import { server } from "./fixture.mjs";
import { provider, team } from "./sso-fixture.mjs";

async function setup(t) {
  const corp = await provider(t);
  const api = await team(t);
  const save = (change = {}) =>
    api.post(
      "sso/settings",
      {
        issuer: corp.issuer,
        client: corp.client,
        secret: corp.secret,
        ...change,
      },
      api.admin,
    );
  /** The first half: the browser comes back from the sign-in service. */
  async function begin() {
    const started = await api.post("sso/start");
    assert.equal(started.status, 200, started.text);
    const [cookie] = started.cookies;
    const res = await fetch(started.json().url, { redirect: "manual" });
    const back = new URL(res.headers.get("location"));
    assert.equal(back.origin, "https://team.test");
    return { cookie, path: back.pathname + back.search };
  }
  const finish = ({ cookie, path }) =>
    api.ask(path, {
      headers: {
        cookie,
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
      },
    });
  const signIn = async () => finish(await begin());
  const session = (res) =>
    res.cookies.find((c) => /^__Host-mergeyard=./.test(c)) ?? "";
  const snapshot = async (cookie = api.admin) =>
    (await api.get("snapshot", cookie)).json();
  const allow = (id, role, repos = []) =>
    api.post("people", { id, role, repos }, api.admin);
  return { corp, api, save, begin, finish, signIn, session, snapshot, allow };
}

test("someone new waits until an administrator chooses what they may see", async (t) => {
  const { corp, api, save, signIn, session, snapshot, allow } = await setup(t);
  assert.deepEqual((await api.get("sso")).json(), { available: false });
  assert.equal((await api.post("sso/start")).status, 409);
  assert.equal((await save()).status, 204);
  assert.deepEqual((await api.get("sso")).json(), { available: true });

  let res = await signIn();
  assert.equal(res.status, 403);
  assert.match(res.text, /Waiting for access.*ada@corp\.test/s);
  assert.equal(session(res), "");
  const asked = corp.asked[0];
  assert.equal(asked.scope, "openid profile");
  assert.equal(asked.code_challenge_method, "S256");
  assert(!JSON.stringify(asked).includes(corp.secret));
  let state = await snapshot();
  assert.deepEqual(state.sso, { issuer: corp.issuer, client: corp.client });
  assert(!JSON.stringify(state).includes(corp.secret));
  const [ada] = state.people;
  assert.equal(ada.name, "Ada <b>");
  assert.equal(ada.role, null);

  for (const repo of ["org/a", "org/b", "org/c"])
    assert.equal((await api.post("projects", { repo }, api.admin)).status, 204);
  api.sql(
    "INSERT INTO runs(id,repo,number,request,state) VALUES(1,'org/a',1,'one','Done'),(2,'org/b',1,'two','Done'),(3,'org/c',1,'three','Done');" +
      "INSERT INTO problems(repo,code,detail) VALUES('org/b','x','mine'),('org/c','x','secret');",
  );
  assert.equal((await allow(ada.id, "viewer")).status, 400);
  assert.equal((await allow(ada.id, "viewer", ["org/none"])).status, 409);
  assert.equal((await allow(ada.id, "owner")).status, 400);
  assert.equal((await allow(ada.id, "viewer", ["org/a", "org/b"])).status, 204);

  res = await signIn();
  assert.equal(res.status, 200, res.text);
  assert.match(res.headers["content-security-policy"], /script-src 'nonce-/);
  assert.equal(res.headers["referrer-policy"], "no-referrer");
  assert(
    res.headers["set-cookie"].some((c) =>
      /^__Host-mergeyard=\w{32};.*SameSite=Strict.*Max-Age=43200; Secure/.test(
        c,
      ),
    ),
  );
  const cookie = session(res);
  state = await snapshot(cookie);
  assert.deepEqual(state.me.repos, ["org/a", "org/b"]);
  assert.deepEqual(
    state.runs.map((r) => r.id),
    [2, 1],
  );
  assert.deepEqual(
    state.projects.map((p) => p.repo),
    ["org/a", "org/b"],
  );
  assert.deepEqual(
    state.problems.map((p) => p.detail),
    ["mine"],
  );
  assert(!/org\/c|secret/.test(JSON.stringify(state)));
  assert.equal((await api.get("runs/2", cookie)).status, 200);
  assert.equal((await api.get("runs/3", cookie)).status, 404);
  assert.equal(
    (await api.post("people", { id: ada.id, role: "admin" }, cookie)).status,
    403,
  );

  // An open page notices another choice of projects without a new sign-in.
  assert.equal((await allow(ada.id, "viewer", ["org/c"])).status, 204);
  const patch = (await api.get("updates?since=" + state.cursor, cookie)).json();
  assert(patch.cursor > state.cursor);
  assert.deepEqual(patch.me.repos, ["org/c"]);
  assert.equal((await api.get("runs/2", cookie)).status, 404);

  // A project that comes back under its name does not bring the access back.
  await api.post("projects/delete", { repo: "org/c" }, api.admin);
  await api.post("projects", { repo: "org/c" }, api.admin);
  assert.deepEqual((await snapshot(cookie)).projects, []);

  // Another role ends the session. So does a removal.
  assert.equal((await allow(ada.id, "admin")).status, 204);
  assert.equal((await api.get("me", cookie)).status, 401);
  const boss = session(await signIn());
  assert.equal((await snapshot(boss)).me.role, "admin");
  const own = await api.post("people", { id: ada.id, role: null }, boss);
  assert.equal(own.status, 409);
  assert.equal((await allow(ada.id, null)).status, 204);
  assert.equal((await api.get("me", boss)).status, 401);
  assert.equal((await signIn()).status, 403);
});

test("a person is their subject, whatever name or address they show", async (t) => {
  const { corp, save, signIn, session, snapshot, allow } = await setup(t);
  await save();
  await signIn();
  const [ada] = (await snapshot()).people;
  await allow(ada.id, "admin");
  corp.user = { ...corp.user, sub: "ada-1" };
  const other = await signIn();
  assert.equal(other.status, 403);
  corp.user = {
    sub: "Ada-1",
    name: "Ada Two",
    preferred_username: "new@corp.test",
  };
  assert.notEqual(session(await signIn()), "");
  const people = (await snapshot()).people;
  assert.equal(people.length, 2);
  assert.equal(people.find((p) => p.id === ada.id).account, "new@corp.test");
});

test("a sign-in counts once, in the browser that started it, and for this server", async (t) => {
  const { corp, api, save, begin, finish, signIn, session, snapshot, allow } =
    await setup(t);
  await save();
  await signIn();
  await allow((await snapshot()).people[0].id, "admin");
  const mine = await begin();
  const theirs = await begin();
  assert.equal((await finish({ ...mine, cookie: "" })).status, 404);
  assert.equal((await finish({ ...mine, cookie: theirs.cookie })).status, 404);
  assert.equal((await finish(mine)).status, 200);
  assert.equal((await finish(mine)).status, 404);
  const cancelled = await begin();
  const { searchParams } = new URL("https://x" + cancelled.path);
  const refused = await finish({
    ...cancelled,
    path: `/sign-in/return?error=access_denied&error_description=%3Cscript%3E&state=${searchParams.get("state")}`,
  });
  assert.equal(refused.status, 403);
  assert(!refused.text.includes("<script"));
  for (const claims of [
    { iss: "https://other.test" },
    { aud: "other" },
    { aud: [corp.client, "other"] },
    { nonce: "other" },
    { exp: 1000 },
    { sub: "" },
  ]) {
    corp.claims = claims;
    const res = await signIn();
    assert.equal(res.status, 502, JSON.stringify(claims));
    assert.equal(session(res), "");
  }
  corp.claims = {};
  // Only the way back may come from another site.
  for (const path of ["/", "/api/v1/sso"])
    assert.equal(
      (await api.ask(path, { headers: { "sec-fetch-site": "cross-site" } }))
        .status,
      403,
    );
  const foreign = await api.ask("/api/v1/sso/start", {
    method: "POST",
    headers: { origin: "https://evil.test" },
  });
  assert.equal(foreign.status, 403);
  corp.secret = "rotated";
  assert.match((await signIn()).text, /does not accept the client secret/);
});

test("other settings end the access that the earlier ones gave", async (t) => {
  const { corp, api, save, begin, finish, signIn, session, snapshot, allow } =
    await setup(t);
  for (const issuer of ["http://corp.test", "corp", "https://u:p@corp.test"])
    assert.equal((await save({ issuer })).status, 400);
  assert.equal((await save({ issuer: corp.issuer + "/x" })).status, 422);
  assert.equal((await save({ secret: "" })).status, 400);
  // The address of the document is as good as the one of the issuer.
  const file = corp.issuer + "/.well-known/openid-configuration";
  assert.equal((await save({ issuer: file })).status, 204);
  await signIn();
  const [ada] = (await snapshot()).people;
  await allow(ada.id, "admin");
  let cookie = session(await signIn());

  // A new secret changes nothing for the people.
  corp.secret = "second";
  corp.methods = ["client_secret_post"];
  assert.equal((await save()).status, 204);
  assert.equal((await save({ secret: "" })).status, 204);
  assert.equal((await api.get("me", cookie)).status, 200);
  assert.notEqual(session(await signIn()), "");

  // Turned off while somebody is on the way back.
  const late = await begin();
  corp.before = async () => {
    corp.before = async () => {};
    assert.equal((await api.post("sso/remove", {}, api.admin)).status, 204);
  };
  assert.equal((await finish(late)).status, 409);
  assert.equal((await api.get("me", cookie)).status, 401);
  assert.equal((await snapshot()).sso, null);

  // The same service knows its people again, another one does not.
  assert.equal((await save()).status, 204);
  cookie = session(await signIn());
  assert.notEqual(cookie, "");
  corp.client = "another";
  assert.equal((await save({ secret: "" })).status, 400);
  assert.equal((await save()).status, 204);
  assert.equal((await api.get("me", cookie)).status, 401);
  assert.deepEqual((await snapshot()).people, []);
  assert.equal((await signIn()).status, 403);
});

test("a personal server has no company sign-in", async (t) => {
  const corp = await provider(t);
  const api = await server(t);
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const { issuer, client, secret } = corp;
  const res = await api.post(
    "/api/v1/sso/settings",
    { issuer, client, secret },
    cookie,
  );
  assert.equal(res.status, 409);
  assert.equal((await api.post("/api/v1/sso/start", {})).status, 409);
});
