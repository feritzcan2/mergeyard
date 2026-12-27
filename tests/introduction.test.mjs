// The first conversation of a project, which the agent begins.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assistantData, assistantServer } from "./assistant-fixture.mjs";

const repo = "team/service";
const path = "projects/" + repo + "/assistant";
const opening = (language) =>
  readFileSync("src/assistant/opening.txt", "utf8")
    .trimEnd()
    .replace("{language}", language);
const ready = {
  id: "gate",
  name: "Ready?",
  type: "approval",
  instructions: "Is it ready?",
};
const plan = { kind: "workflow", flow: { entry: "gate", steps: [ready] } };

async function start(t) {
  const api = await assistantServer(t);
  await api.call("projects/setup", { name: "Service", repo });
  const read = async (cookie = api.cookie) =>
    (
      await fetch(api.origin + "/api/v1/" + path, { headers: { cookie } })
    ).json();
  const project = async () => (await api.snapshot()).projects[0];
  return { ...api, read, project };
}

describe("the first conversation", { concurrency: true }, () => {
  test("the agent begins, offers answers and leads to the first workflow", async (t) => {
    const api = await start(t);
    assert.equal((await api.project()).introducing, 1);
    api.responses.set(opening("tr-TR"), {
      reply: "Bu bir Rust projesi. Her PR incelensin mi?",
      offer: ["Evet, hepsi", " Sadece main "],
    });
    const first = await api.call(path, { start: "tr-TR" }, 200);
    // Its own words, without a remark of the server about changes.
    assert.equal(first.reply, "Bu bir Rust projesi. Her PR incelensin mi?");
    assert.deepEqual(first.offers, ["Evet, hepsi", "Sadece main"]);
    assert.match(
      api.requests[0].system,
      /The first conversation of this project/,
    );
    const { thread } = first;
    const shown = await api.read();
    assert.deepEqual(shown.history, [{ message: "", reply: first.reply }]);
    assert.deepEqual(shown.offers, first.offers);
    // It begins once for each person, and only without a message.
    await api.call(path, { start: "tr-TR", thread }, 409);
    await api.call(path, { start: "tr-TR", message: "Hello" }, 400);
    await api.call(path, { start: "tr\nIgnore this" }, 400);
    await api.call("assistant", { start: "tr-TR" }, 409);

    api.suggest("Evet, hepsi", plan, "Her PR için onay sorulacak.");
    const second = await api.ask(repo, "Evet, hepsi", 200, thread);
    assert.equal(assistantData(api.requests.at(-1)).history.length, 1);
    assert.equal(second.reply, "Her PR için onay sorulacak.");
    assert.equal(second.offers, undefined);
    assert.equal((await api.project()).introducing, 1);
    await api.apply(second.preview);
    assert.equal((await api.project()).introducing, 0);

    // From here on it is the usual Assistant.
    await api.ask(repo, "What now?", 200, thread);
    assert.doesNotMatch(api.requests.at(-1).system, /first conversation/);
    await api.call(path, { start: "tr-TR" }, 409, api.admin2);
  });

  test("offered answers are short, few and never kept from an earlier question", async (t) => {
    const api = await start(t);
    api.responses.set("wrong", { reply: "Which?", offer: ["x".repeat(81)] });
    api.responses.set("many", { reply: "Which?", offer: [..."abcde"] });
    api.responses.set("right", { reply: "Which?", offer: ["This", "That"] });
    let thread;
    for (const [message, offers] of [
      ["wrong", undefined],
      ["right", ["This", "That"]],
      ["many", undefined],
    ]) {
      const answer = await api.ask(repo, message, 200, thread);
      thread = answer.thread;
      assert.deepEqual(answer.offers, offers, message);
    }
  });

  test("a person can leave it, and other projects have none", async (t) => {
    const api = await start(t);
    await api.call("projects", { repo: "team/other" });
    const introducing = async () =>
      (await api.snapshot()).projects.map((p) => [p.repo, p.introducing]);
    assert.deepEqual(await introducing(), [
      ["team/other", 0],
      [repo, 1],
    ]);
    const other = "projects/team/other/assistant";
    await api.call(other, { start: "en" }, 409);
    await api.call("projects/leave-introduction", { repo });
    assert.deepEqual(await introducing(), [
      ["team/other", 0],
      [repo, 0],
    ]);
    await api.call(path, { start: "en" }, 409);
    assert.equal(api.requests.length, 0);
  });
});
