import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { server } from "./fixture.mjs";
import { SCOPES, slack } from "./slack-fixture.mjs";

const APP = "MERGEYARD_SLACK_APP_TOKEN";
const BOT = "MERGEYARD_SLACK_BOT_TOKEN";

test("Slack settings — names, permissions, joining, moving and removing channels", async (t) => {
  const mock = await slack(t);
  const api = await server(t, { MERGEYARD_FIXTURE_URL: mock.url });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const get = async (path) =>
    (
      await fetch(api.origin + "/api/v1/" + path, { headers: { cookie } })
    ).json();
  const post = async (path, body, status = 204) => {
    const res = await api.post("/api/v1/" + path, body, cookie);
    assert.equal(res.status, status, path);
    return status === 204 ? null : res.json();
  };
  const connect = (values) =>
    post("connections/check", { service: "slack", values }, 200);

  // Before any token the page can already offer the app to create.
  const before = await get("slack/directory");
  assert.deepEqual(Object.keys(before), ["create"]);
  const manifest = JSON.parse(
    new URL(before.create).searchParams.get("manifest_json"),
  );
  assert.equal(manifest.oauth_config.scopes.bot.join(), SCOPES);
  assert.deepEqual(mock.calls, []);

  // Two tokens that Slack accepts one by one can still be a wrong pair.
  let reply = await connect({ [APP]: "xapp-1-A2-x", [BOT]: "xoxb-good" });
  assert.equal(reply.state, "rejected");
  assert.match(reply.message, /different apps/);
  mock.scopes = "chat:write,channels:read,users:read";
  reply = await connect({ [APP]: "xapp-1-A1-x", [BOT]: "xoxb-good" });
  assert.equal(reply.state, "checked");
  const { slack: check } = (await get("snapshot")).connectionChecks;
  assert.equal(check.state, "warning");
  assert.match(check.detail, /Acme · Missing bot scopes: app_mentions:read/);

  // Without the private scope the public channels are still listed.
  let directory = await get("slack/directory");
  assert(directory.missing.includes("groups:read"));
  assert.deepEqual(
    directory.channels.items.map((c) => c.name),
    ["billing", "support"],
  );
  mock.scopes = "chat:write";
  directory = await get("slack/directory?refresh=true");
  assert.match(directory.channels.note, /missing the scope channels:read/);
  assert.match(directory.people.note, /missing the scope users:read/);
  mock.scopes = SCOPES;
  directory = await get("slack/directory?refresh=true");
  assert.deepEqual(directory.team, { id: "T10001", name: "Acme" });
  assert.equal(directory.bot, "mergeyard");
  assert.deepEqual(directory.missing, []);
  assert.equal(directory.channels.note, null);
  assert.deepEqual(
    directory.channels.items.map((c) => c.name),
    ["billing", "leads", "support"],
  );
  assert.deepEqual(
    directory.people.items.map((p) => p.name),
    ["Ada Lovelace", "Alan", "guest"],
  );
  assert.equal(directory.people.items[2].guest, true);
  assert.doesNotMatch(JSON.stringify(directory), /xoxb|xapp/);
  const asked = mock.calls.length;
  await get("slack/directory");
  assert.equal(
    mock.calls.slice(asked).filter((m) => m.endsWith(".list")).length,
    0,
  );

  await post("projects", { repo: "org/one" });
  await post("projects", { repo: "org/two" });
  const link = {
    repo: "org/one",
    team: "T10001",
    channel: "C10001",
    requesters: "U10001",
    approvers: "U10002",
    prompt: "Clarify",
    enabled: true,
    respond: true,
  };
  reply = await post("slack/links", link, 422);
  assert.match(reply.error, /bot is not in this channel/);
  reply = await post("slack/links", { ...link, approvers: "" }, 400);
  assert.match(reply.error, /one who can approve/);
  assert.equal((await get("snapshot")).links.length, 0);
  await post("slack/links", { ...link, join: true });
  assert(mock.calls.includes("conversations.join"));
  assert.equal(
    (await get("slack/directory")).channels.items[0].member,
    true,
    "A join refreshes the list",
  );
  assert.deepEqual(
    (await get("snapshot")).names.sort((a, b) => a.id.localeCompare(b.id)),
    [
      { id: "C10001", name: "billing" },
      { id: "U10001", name: "Ada Lovelace" },
      { id: "U10002", name: "Alan" },
    ],
    "A saved link keeps the names it was checked with",
  );
  reply = await post("slack/links", { ...link, approvers: "U10003" }, 422);
  assert.match(reply.error, /U10003/);
  reply = await post("slack/links", { ...link, repo: "org/two" }, 409);
  assert.match(reply.error, /another project/);
  const key = { team: link.team, channel: link.channel };
  await post("slack/links/remove", key);
  await post("slack/links/remove", key, 409);
  assert.equal((await get("snapshot")).links.length, 0);
  // A removed channel can start again elsewhere, without its old reply setting.
  await post("slack/links", { ...link, repo: "org/two", respond: false });
  const [moved] = (await get("snapshot")).links;
  assert.deepEqual([moved.repo, moved.respond], ["org/two", 0]);

  // Removing the last channel also clears what was wrong with it.
  await post("connections", { key: BOT, value: null });
  for (let i = 0; i < 100; i++) {
    if ((await get("snapshot")).problems.length) break;
    await delay(60);
  }
  assert.equal((await get("snapshot")).problems[0].code, "slack-connection");
  await post("slack/links/remove", key);
  assert.deepEqual((await get("snapshot")).problems, []);
});
