import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { assistantData, assistantServer } from "./assistant-fixture.mjs";
import {
  connect,
  desktop,
  files,
  personal,
  turns,
  until,
} from "./subscription-fixture.mjs";

const mac = process.platform === "darwin";
const repo = "team/service";
const path = "projects/" + repo + "/assistant";
const read = async (api, cookie = api.cookie, scope = path) => {
  const res = await fetch(api.origin + "/api/v1/" + scope, {
    headers: { cookie },
  });
  assert.equal(res.status, 200);
  return res.json();
};
const saved = (api) =>
  files(join(api.dir, "accounts"))
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => name.slice(-42, -6));
const data = (turn) =>
  JSON.parse(turn.input.split("\n\nUNTRUSTED_DATA_JSON\n")[1]);

// Each test has a server of its own.
describe("saved conversations", { concurrency: true }, () => {
  test("a conversation survives a restart, belongs to its device and expires after 30 days", async (t) => {
    const api = await assistantServer(t);
    await api.call("projects", { repo });
    const reply = "Uzun cevap " + "x".repeat(3000);
    api.responses.set("first", { reply });
    const sent = await api.ask(repo, "first");
    const { thread } = sent;
    assert.ok(sent.reply.startsWith(reply));
    await api.ask(repo, "second", 200, thread);
    const next = await api.restart();
    const shown = await read(next, api.cookie);
    assert.equal(shown.thread, thread);
    assert.deepEqual(shown.history[0], {
      message: "first",
      reply: sent.reply,
    });
    assert.equal(shown.history.length, 2);
    assert.deepEqual(await read(next, api.admin2), {});
    assert.deepEqual(await read(next, api.cookie, "assistant"), {});
    const post = (body, cookie = api.cookie) =>
      next.post("/api/v1/" + path, body, cookie);
    assert.equal(
      (await post({ message: "steal", thread }, api.admin2)).status,
      409,
    );
    assert.equal((await post({ message: "third", thread })).status, 200);
    assert.deepEqual(
      assistantData(api.requests.at(-1)).history.map((e) => e.message),
      ["first", "second"],
    );
    // Only the last 100 exchanges stay.
    api.sql(`with recursive n(i) as (select 1 union all select i+1 from n where i<120)
    insert into assistant_messages(thread,message,reply,diagnostics) select '${thread}','m'||i,'r',0 from n`);
    assert.equal((await post({ message: "fourth", thread })).status, 200);
    assert.equal(api.sql("select count(*) from assistant_messages"), "100");
    api.sql("update assistant_chats set updated=unixepoch()-31*86400");
    const last = await next.restart();
    assert.deepEqual(await read(last, api.cookie), {});
  });

  test("signing a device out deletes its conversations only", async (t) => {
    const api = await assistantServer(t);
    await api.call("projects", { repo });
    await api.ask(repo, "mine");
    await api.ask(repo, "theirs", 200, undefined, api.admin2);
    const me = await (
      await fetch(api.origin + "/api/v1/me", {
        headers: { cookie: api.admin2 },
      })
    ).json();
    await api.call("devices/" + me.device + "/revoke", {});
    assert.equal(api.sql("select message from assistant_messages"), "mine");
  });

  if (mac)
    for (const provider of ["claude", "codex"])
      test(`${provider} continues one session until it cannot be trusted`, async (t) => {
        const api = await personal(t);
        const { cookie } = await desktop(api);
        const own = {
          ...api,
          action: (p, action, fields = {}) =>
            api.action(p, action, fields, 204, cookie),
          get: (p) => api.get(p, cookie),
        };
        const choice = await connect(own, provider);
        await api.call("projects", { repo });
        let thread;
        const ask = async (message, status = 200, fields = {}) => {
          const result = await api.call(
            path,
            { message, thread, personal: choice, ...fields },
            status,
            cookie,
          );
          thread = result.thread ?? thread;
          return turns(api).at(-1);
        };
        const first = await ask("one");
        assert.equal(first.resumed, false);
        assert.deepEqual(data(first).history, []);
        const second = await ask("two");
        assert.equal(second.session, first.session);
        assert.equal(second.resumed, true);
        assert.equal(data(second).history, undefined);
        assert.equal(data(second).scope, repo);
        assert.ok("workflow" in data(second) || "version" in data(second));

        // A second round sends only what is new.
        const round = await ask("Read application status");
        assert.equal(round.session, first.session);
        assert.deepEqual(Object.keys(data(round)).sort(), [
          "readsLeft",
          "results",
          "scope",
        ]);
        assert.equal(data(round).results.length, 1);
        assert.deepEqual(saved(api), [first.session]);

        // A rejected answer is not part of the conversation.
        await ask("Suggest: not an answer", 400);
        await until(() => !saved(api).length);
        const fresh = await ask("three");
        assert.equal(fresh.resumed, false);
        assert.notEqual(fresh.session, first.session);
        assert.deepEqual(
          data(fresh).history.map((e) => e.message),
          ["one", "two", "Read application status"],
        );

        // Neither is a stopped one.
        const turn = crypto.randomUUID();
        const stopped = ask("Hang", 409, { turn });
        await until(() => turns(api).at(-1).input.startsWith("Hang"));
        await api.call(path + "/stop", { turn }, 200, cookie);
        await stopped;
        await until(() => !saved(api).length);

        // Another model starts over with the recent exchanges.
        const other = await ask("four");
        const model = await ask("five", 200, {
          personal: { ...choice, model: "different" },
        });
        assert.equal(model.resumed, false);
        assert.equal(data(model).history.at(-1).message, "four");
        await until(() => !saved(api).includes(other.session));
        assert.deepEqual(saved(api), [model.session]);

        // The server's own model has no session, and the next one is complete.
        await api.call(path, { message: "server", thread }, 200, cookie);
        await until(() => !saved(api).length);
        const back = await ask("six");
        assert.equal(data(back).history.at(-1).message, "server");

        // The account's sessions go with it. The conversation continues.
        await own.action(provider, "disconnect");
        assert.deepEqual(saved(api), []);
        Object.assign(choice, await connect(own, provider));
        const again = await ask("seven");
        assert.equal(again.resumed, false);
        assert.equal(data(again).history.at(-1).message, "six");

        await api.call(path + "/stop", { thread }, 200, cookie);
        await until(() => !saved(api).length);
        assert.deepEqual(await read(api, cookie), {});
        assert.equal(api.sql("select count(*) from assistant_messages"), "0");
      });

  if (mac)
    test("a session survives a restart, unused ones are removed and problem details stay flagged", async (t) => {
      const api = await personal(t);
      const { cookie } = await desktop(api);
      const own = {
        ...api,
        action: (p, action, fields = {}) =>
          api.action(p, action, fields, 204, cookie),
        get: (p) => api.get(p, cookie),
      };
      const choice = await connect(own, "claude");
      await api.call("projects", { repo });
      const body = { personal: choice };
      const { thread } = await api.call(
        path,
        { ...body, message: "one" },
        200,
        cookie,
      );
      await api.call("assistant", { ...body, message: "two" }, 200, cookie);
      assert.equal(saved(api).length, 2);
      // As if this session had read untrusted details many exchanges ago.
      api.sql(`update assistant_chats set session=json_set(session,'$.diagnostics',json('true')) where repo='${repo}';
      update assistant_chats set session=null where repo='@workspace'`);
      const next = await api.restart();
      await until(() => saved(api).length === 1);
      const message =
        "Suggest: " +
        JSON.stringify({
          reply: "Lower it?",
          action: {
            kind: "project",
            operation: { type: "runnerLimit", max: 1 },
          },
        });
      const res = await next.post(
        "/api/v1/" + path,
        { ...body, message, thread },
        cookie,
      );
      const result = await res.json();
      assert.equal(res.status, 200, JSON.stringify(result));
      assert.equal(turns(api).at(-1).resumed, true);
      assert.match(
        JSON.stringify(result.preview.impact.warnings),
        /untrusted run or problem details/,
      );
      // Only the program's records are kept, never its working directory.
      const [id] = saved(api);
      for (const name of files(join(api.dir, "accounts")))
        assert.ok(!name.endsWith("claude/" + id), name);
    });
});
