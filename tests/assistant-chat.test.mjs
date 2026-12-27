import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { assistantData, assistantServer } from "./assistant-fixture.mjs";

const repo = "team/service";
const path = "projects/" + repo + "/assistant";
const read = async (api, cookie = api.cookie, scope = path) => {
  const res = await fetch(api.origin + "/api/v1/" + scope, {
    headers: { cookie },
  });
  assert.equal(res.status, 200);
  return res.json();
};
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
});
