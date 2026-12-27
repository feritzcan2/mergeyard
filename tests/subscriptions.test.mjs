import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desktop, files, personal, until } from "./subscription-fixture.mjs";

const mac = process.platform === "darwin";
const attempt = () => ({ attempt: crypto.randomUUID() });
const gone = (pid) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    if (e.code === "ESRCH") return true;
    throw e;
  }
};
const empty = (dir) =>
  !files(join(dir, "accounts")).some((v) =>
    /test-session|pending|linked|confirmed/.test(v),
  );

if (mac)
  test("P25 · status and logout refuse an unsigned substitute without running it", async (t) => {
    const api = await personal(t);
    await api.action("claude", "login", attempt());
    const bin = join(api.dir, ".local/bin/claude");
    const substitute = join(api.dir, "alternate-claude");
    renameSync(bin, substitute);
    symlinkSync(substitute, bin);
    const before = api.events();
    const res = await fetch(api.origin + "/api/v1/subscriptions", {
      headers: { cookie: api.cookie },
    });
    assert.equal(res.status, 200);
    const row = (await res.json()).accounts.find(
      (a) => a.provider === "claude",
    );
    assert.equal(row.state, "unavailable");
    assert.match(row.problem, /Anthropic signature/);
    // Disconnecting only deletes the token and never needs the program.
    await api.action("claude", "disconnect");
    assert.deepEqual(api.events(), before);
    assert(empty(api.dir));
    api.original();
  });

if (!mac)
  test("P23 · Linux has no personal sign-in endpoint", async (t) => {
    const api = await personal(t);
    await api.action("codex", "login", attempt(), 404);
    assert.equal(
      (
        await fetch(api.origin + "/api/v1/subscriptions", {
          headers: { cookie: api.cookie },
        })
      ).status,
      404,
    );
    assert(!existsSync(join(api.dir, "accounts")));
    assert.deepEqual(api.events(), []);
  });

if (mac)
  for (const provider of ["claude", "codex"]) {
    test(
      "P23A · private sign-in, account check, revocation and disconnect · " +
        provider,
      async (t) => {
        const api = await personal(t);
        const act = (...args) => api.action(provider, ...args);
        assert.equal((await api.get(provider)).state, "signedOut");
        await act("login", attempt());
        const account = await api.get(provider);
        const claude = provider === "claude";
        assert.equal(account.state, claude ? "connected" : "confirm");
        assert.equal(account.email, claude ? null : "owner@example.invalid");
        assert.equal(account.plan, claude ? null : "plus");
        assert.equal((await api.get(provider, api.admin2)).state, "signedOut");
        const { identity } = account;
        await act("confirm", { identity }, 409, api.admin2);
        await act("confirm", { identity: "different" }, 409);
        await act("confirm", { identity });
        assert.equal((await api.get(provider)).state, "connected");
        api.mode("changed");
        assert.equal(
          (await api.get(provider)).state,
          claude ? "signedOut" : "confirm",
        );
        await act("confirm", { identity }, 409);
        api.mode("normal");
        await act("login", attempt(), 409);
        assert.equal((await api.get(provider)).state, "connected");
        assert.doesNotMatch(
          JSON.stringify(await api.snapshot()),
          /owner@example|fake-login-secret|private-org|sk-ant-oat/,
        );
        assert.deepEqual(api.requests, []);
        const later = await api.restart();
        assert.equal(
          (await api.get(provider, api.cookie, later)).state,
          "connected",
        );
        const out = await later.post(
          "/api/v1/subscriptions",
          { provider, action: "disconnect" },
          api.cookie,
        );
        assert.equal(out.status, 204, await out.text());
        assert.equal(
          (await api.get(provider, api.cookie, later)).state,
          "signedOut",
        );
        assert(empty(api.dir));
        api.original();
        assert.deepEqual(
          api.events().map((e) => e.type),
          claude ? ["login"] : ["login", "logout"],
        );
      },
    );
    test(
      "P23A · wrong account, unsafe home, timed out and cancelled sign-in · " +
        provider,
      async (t) => {
        const api = await personal(t, { MERGEYARD_TEST_SIGNIN_TIMEOUT: "1" });
        const act = (...args) => api.action(provider, ...args);
        for (const mode of ["old", "unsafe", "wrong", "reject"]) {
          api.mode(mode);
          const error = await act("login", attempt(), 502);
          assert.doesNotMatch(error.error, /fake-login-secret/);
          assert(empty(api.dir));
        }
        assert.deepEqual(
          api.events().map((e) => e.type),
          provider === "claude"
            ? ["login", "login"]
            : ["login", "logout", "login", "logout"],
          "Unsafe program must not start a sign-in",
        );
        for (const cancel of [true, false]) {
          api.mode("hang");
          const id = attempt();
          const before = api.events().length;
          const wait = act("login", id, cancel ? 409 : 502);
          const event = await until(() => api.events()[before]);
          assert.equal(event.type, "waiting");
          assert.equal((await api.get(provider)).state, "busy");
          if (cancel) {
            await act("cancel", id, 409, api.admin2);
            await act("cancel", attempt(), 409);
            await act("cancel", id);
          }
          const error = await wait;
          assert.match(error.error, cancel ? /cancelled/ : /timed out/);
          await until(() => gone(event.pid) && gone(event.child));
          assert(empty(api.dir));
          assert.equal((await api.get(provider)).state, "signedOut");
        }
        api.original();
      },
    );
  }

if (mac)
  test("P23A · revoked administrator, viewer and server shutdown cannot leave a login", async (t) => {
    const api = await personal(t);
    await api.call("projects", { repo: "org/billing" });
    const { code } = await api.call(
      "devices/invite",
      { name: "Viewer", repo: "org/billing" },
      200,
    );
    const viewer = await api.login(code);
    const url = api.origin + "/api/v1/subscriptions";
    assert.equal(
      (await fetch(url, { headers: { cookie: viewer } })).status,
      403,
    );
    await api.action("codex", "login", attempt(), 403, viewer);
    assert.deepEqual(api.events(), []);
    assert(!existsSync(join(api.dir, "accounts")));
    await api.action(
      "codex",
      "login",
      { ...attempt(), path: "/bin/false" },
      422,
    );
    api.mode("hang");
    const first = api.action("claude", "login", attempt(), 403);
    const event = await until(() => api.events()[0]);
    const { device } = await (
      await fetch(api.origin + "/api/v1/me", {
        headers: { cookie: api.cookie },
      })
    ).json();
    await api.call("devices/" + device + "/revoke", {}, 204, api.admin2);
    await first;
    await until(() => gone(event.pid) && gone(event.child));
    assert(empty(api.dir));
    const last = api.action("codex", "login", attempt(), 409, api.admin2);
    const other = await until(() =>
      api.events().find((e) => e.provider === "codex" && e.type === "waiting"),
    );
    await api.call("drain", {}, 204, api.admin2);
    await last;
    await api.waitForExit();
    await until(() => gone(other.pid) && gone(other.child));
    assert(empty(api.dir));
    api.original();
  });

if (mac) {
  async function connect(api, provider) {
    await api.action(provider, "login", attempt());
    const { state, identity } = await api.get(provider);
    assert.equal(state, "confirm");
    await api.action(provider, "confirm", { identity });
    assert.equal((await api.get(provider)).state, "connected");
  }
  test("P23A · revoking a signed-in device cleans up only that device's accounts", async (t) => {
    const api = await personal(t);
    const { device } = await (
      await fetch(api.origin + "/api/v1/me", {
        headers: { cookie: api.cookie },
      })
    ).json();
    await connect(api, "codex");
    await api.action("codex", "login", attempt(), 204, api.admin2);
    const { identity } = await api.get("codex", api.admin2);
    await api.action("codex", "confirm", { identity }, 204, api.admin2);
    await api.call("devices/" + device + "/revoke", {}, 204, api.admin2);
    await until(() => !existsSync(join(api.dir, "accounts", device, "codex")));
    assert.equal((await api.get("codex", api.admin2)).state, "connected");
    assert.deepEqual(
      api.events().map((e) => e.type),
      ["login", "login", "logout"],
    );
    api.original();
  });
  test("P23A · an incompatible CLI cannot perform logout, but its local profile can be forgotten", async (t) => {
    const api = await personal(t);
    await connect(api, "codex");
    await api.action("codex", "forget", {}, 409);
    assert.equal((await api.get("codex")).state, "connected");
    api.mode("old");
    assert.equal((await api.get("codex")).state, "unavailable");
    await api.action("codex", "disconnect", {}, 502);
    assert(!empty(api.dir));
    await api.action("codex", "forget");
    assert(empty(api.dir));
    assert.equal((await api.get("codex")).state, "signedOut");
    assert.deepEqual(
      api.events().map((e) => e.type),
      ["login"],
    );
    api.original();
  });
  test("P23A · abrupt engine death stops the CLI tree and recovers its unfinished profile", async (t) => {
    const api = await personal(t);
    api.mode("hang");
    const pending = api
      .post(
        "/api/v1/subscriptions",
        { action: "login", provider: "codex", ...attempt() },
        api.cookie,
      )
      .catch(() => undefined);
    const event = await until(() => api.events()[0]);
    assert.equal(event.type, "waiting");
    const later = await api.restart();
    await pending;
    await until(() => gone(event.pid) && gone(event.child) && empty(api.dir));
    assert.deepEqual(
      api.events().map((e) => e.type),
      ["waiting", "logout"],
    );
    assert.equal(
      (await api.get("codex", api.cookie, later)).state,
      "signedOut",
    );
    api.original();
  });
  test("P23A · offline backup and restore do not move a personal account", async (t) => {
    const api = await personal(t);
    await connect(api, "codex");
    const root = mkdtempSync(join(tmpdir(), "mergeyard-private-backup-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = join(root, "backup.db");
    const dest = join(root, "restore");
    await api.call("drain", {});
    await api.waitForExit();
    api.sql(
      "insert into projects(repo) values ('org/restore'); insert into runs(repo,number,request,state) values ('org/restore',1,'an-older-trial','Queued'); insert into personal_runs select last_insert_rowid(),device,'{}' from devices limit 1;",
    );
    execFileSync(api.binary, ["backup", file], api.options);
    const content = readFileSync(file);
    for (const text of [
      "fake-login-secret",
      "owner@example.invalid",
      "private-org",
      api.dir,
    ])
      assert(!content.includes(text));
    execFileSync(api.binary, ["restore", file], {
      env: { ...api.options.env, HOME: dest, MERGEYARD_HOME: dest },
    });
    assert(existsSync(join(dest, "mergeyard.db")));
    assert(!existsSync(join(dest, "accounts")));
    assert.equal(
      execFileSync("sqlite3", [
        join(dest, "mergeyard.db"),
        "select state from runs where request='an-older-trial'; select count(*) from sqlite_master where name='personal_runs'",
      ])
        .toString()
        .trim(),
      "Superseded\n0",
    );
    assert.equal(api.sql("select count(*) from personal_runs"), "1");
    assert(!empty(api.dir));
    api.original();
  });
}

if (mac)
  test("P23A · only the local shell can reopen its profile, and revocation breaks that link", async (t) => {
    const api = await personal(t);
    const link = () => desktop(api);
    const first = await link();
    await api.action("codex", "login", attempt(), 204, first.cookie);
    const { identity } = await api.get("codex", first.cookie);
    await api.action("codex", "confirm", { identity }, 204, first.cookie);
    const second = await link();
    assert.equal(first.device, second.device);
    assert.notEqual(first.cookie, second.cookie);
    const httpStatus = async (cookie) =>
      (
        await fetch(api.origin + "/api/v1/subscriptions", {
          headers: { cookie },
        })
      ).status;
    assert.equal(await httpStatus(first.cookie), 401);
    assert.equal((await api.get("codex", second.cookie)).state, "connected");
    assert.equal((await api.get()).state, "signedOut");
    const consoleCode = execFileSync(api.binary, ["pair"], api.options)
      .toString()
      .trim()
      .split("\n")
      .at(-1);
    const forged = await api.post("/api/v1/pair", {
      code: consoleCode,
      desktop: true,
      device: first.device,
    });
    if (forged.status === 200) {
      const other = forged.headers.get("set-cookie").split(";")[0];
      assert.equal((await api.get("codex", other)).state, "signedOut");
    } else assert.equal(forged.status, 400);
    api.sql(
      "UPDATE devices SET expires=unixepoch()-1 WHERE device=(SELECT device FROM desktop)",
    );
    assert.equal(await httpStatus(second.cookie), 401);
    const third = await link();
    assert.notEqual(second.device, third.device);
    assert.equal(await httpStatus(second.cookie), 401);
    assert.equal((await api.get("codex", third.cookie)).state, "connected");
    await api.call("devices/" + third.device + "/revoke", {}, 204, api.admin2);
    const last = await link();
    assert.notEqual(last.device, third.device);
    assert.equal((await api.get("codex", last.cookie)).state, "signedOut");
    await until(() => empty(api.dir));
    assert.deepEqual(
      api.events().map((e) => e.type),
      ["login", "logout"],
    );
    api.original();
  });

if (mac)
  test("P23A · repeated failed logout stops after two attempts until restart", async (t) => {
    const api = await personal(t);
    const { device } = await (
      await fetch(api.origin + "/api/v1/me", {
        headers: { cookie: api.cookie },
      })
    ).json();
    await api.get();
    assert(!existsSync(join(api.dir, "accounts")));
    await api.action("codex", "login", attempt());
    api.mode("logout-fails");
    await api.call("devices/" + device + "/revoke", {}, 204, api.admin2);
    const failures = () =>
      api.events().filter((e) => e.type === "failed logout").length;
    await until(() => failures() >= 2);
    const url = api.origin + "/api/v1/subscriptions";
    const status = async () =>
      (await fetch(url, { headers: { cookie: api.admin2 } })).json();
    await until(async () => (await status()).cleanupFailed);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    assert.equal(failures(), 2);
    api.mode("normal");
    await api.restart();
    await until(() => empty(api.dir));
    assert.deepEqual(
      api.events().map((x) => x.type),
      ["login", "failed logout", "failed logout", "logout"],
    );
    api.original();
  });

if (mac)
  test("One Claude sign-in serves this Mac and the project VMs", async (t) => {
    const api = await personal(t);
    const { cookie, device } = await desktop(api);
    const secret = join(api.dir, "MERGEYARD_CLAUDE_TOKEN.secret");
    const get = (who = cookie, app = api) => api.get("claude", who, app);
    api.mode("reject");
    const denied = await api.action("claude", "login", attempt(), 502, cookie);
    assert.match(denied.error, /not completed/);
    assert(!existsSync(secret));
    api.mode("normal");

    await api.action("claude", "login", attempt(), 204, cookie);
    assert.equal((await get()).state, "connected");
    assert.match(readFileSync(secret, "utf8"), /^sk-ant-oat01-/);
    assert(!JSON.stringify(await api.snapshot()).includes("sk-ant-oat"));
    // Nothing of the temporary configuration is left.
    assert(!files(join(api.dir, "accounts")).some((v) => /setup-tr/.test(v)));

    // The token stays while another device uses it.
    await api.action("claude", "login", attempt(), 204, api.admin2);
    await api.action("claude", "disconnect", {}, 204, api.admin2);
    assert(!existsSync(secret));
    assert.equal((await get()).state, "signedOut");
    await api.action("claude", "login", attempt(), 204, cookie);
    await api.action("claude", "login", attempt(), 204, api.admin2);
    await api.call("devices/" + device + "/revoke", {}, 204, api.admin2);
    const profiles = () =>
      files(join(api.dir, "accounts")).filter((v) => v.endsWith("/linked"));
    await until(() => profiles().length === 1);
    assert.equal((await get(api.admin2)).state, "connected");
    assert(existsSync(secret));
    api.original();
  });

if (mac)
  test("An earlier Mac sign-in ends and its app takes over the token of the VMs", async (t) => {
    const api = await personal(t);
    const { cookie } = await desktop(api);
    const profile = api.sql("select profile from desktop");
    const secret = join(api.dir, "MERGEYARD_CLAUDE_TOKEN.secret");
    const token = "sk-ant-oat01-" + "fixture_".repeat(12);
    writeFileSync(secret, token, { mode: 0o600 });
    const old = join(api.dir, "accounts", profile, "claude");
    const id = crypto.randomUUID();
    const config = join(old, id);
    mkdirSync(config, { recursive: true, mode: 0o700 });
    writeFileSync(join(config, "test-session"), "earlier");
    writeFileSync(join(old, "confirmed"), "0".repeat(64));
    writeFileSync(join(old, "linked"), id);
    await until(
      async () => (await api.get("claude", cookie)).state === "connected",
    );
    assert(!existsSync(join(config, "test-session")));
    assert.equal(readFileSync(secret, "utf8"), token);
    assert.deepEqual(
      api.events().map((e) => e.type),
      ["logout"],
    );
    api.original();
  });
