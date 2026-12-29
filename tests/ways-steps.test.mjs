import test from "node:test";
import assert from "node:assert/strict";
import { waySteps } from "../ui/waySteps.ts";

const at = (state) => [{ id: "claude", state }];
const facts = (more) => ({
  able: true,
  agents: at("ready"),
  fields: true,
  settled: true,
  test: "passed",
  ...more,
});
const steps = (more) =>
  waySteps(facts(more))
    .map((s) => ({ done: "+", now: "*", later: "-" })[s.state] + s.id)
    .join(" ");

test("one step after the other leads to jobs that can run", () => {
  const fresh = { settled: false, test: undefined, agents: at("unknown") };
  for (const [more, expected] of [
    // Another way was only chosen on the page. Assistant works where the jobs
    // run until then.
    [{ ...fresh, draft: "way" }, "+computer -claude *assistant -test"],
    [
      { ...fresh, draft: "way", able: false },
      "*computer -claude -assistant -test",
    ],
    [{ ...fresh, draft: "entries" }, "+computer -claude +assistant *test"],
    // It is saved, and only a test can look for the sign-in.
    [fresh, "+computer -claude -assistant *test"],
    [
      { ...fresh, agents: at("lacks"), test: "passed" },
      "+computer *claude -assistant -test",
    ],
    [{ settled: false }, "+computer +claude *assistant +test"],
    [{}, "+computer +claude +assistant +test"],
  ])
    assert.equal(steps(more), expected);
});

test("a problem stands at the step that solves it", () => {
  for (const [more, expected] of [
    // The test said that before the computer lost its problem.
    [{ able: false, test: "failed" }, "*computer +claude +assistant -test"],
    [{ test: "solved" }, "+computer +claude +assistant *test"],
    [{ test: "failed" }, "+computer +claude +assistant *test"],
    [
      { test: "failed", settled: false, agents: at("unknown") },
      "+computer -claude -assistant *test",
    ],
    // A passed test alone is no success.
    [{ agents: at("lacks") }, "+computer *claude +assistant -test"],
    [{ test: "running" }, "+computer +claude +assistant *test"],
  ])
    assert.equal(steps(more), expected);
});

test("nothing else is next while Assistant works or asks", () => {
  for (const [more, expected] of [
    [{ assistant: true, test: "failed" }, "+computer +claude *assistant -test"],
    [
      { assistant: true, agents: at("lacks") },
      "+computer -claude *assistant -test",
    ],
    // It goes on after the test, so this is not the end yet.
    [{ assistant: true }, "+computer +claude *assistant +test"],
    [{ assistant: true, able: false }, "*computer +claude +assistant +test"],
  ])
    assert.equal(steps(more), expected);
});

test("a way without settings has only the steps that it needs", () => {
  const local = { fields: false, settled: false, test: undefined };
  for (const [more, expected] of [
    [{}, "+computer +claude"],
    [{ agents: at("lacks") }, "+computer *claude"],
    [{ agents: [] }, "+computer"],
    [{ draft: "way" }, "+computer +claude *test"],
    [{ test: "failed" }, "+computer +claude *test"],
    // It can suggest another way.
    [{ assistant: true }, "+computer +claude *assistant"],
  ])
    assert.equal(steps({ ...local, ...more }), expected);
});
