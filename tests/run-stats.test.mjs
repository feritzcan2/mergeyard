import test from "node:test";
import assert from "node:assert/strict";
import * as stats from "../ui/runStats.ts";

const run = (id, fields = {}) => ({
  id,
  repo: "org/a",
  number: 7,
  title: "Title",
  state: "Done",
  created: id,
  ...fields,
});
const ids = (runs) => runs.map((r) => r.id);

test("successRate counts the runs that did not fail", () => {
  assert.equal(stats.successRate([]), 0);
  assert.equal(stats.successRate([run(1), run(2)]), 100);
  assert.equal(
    stats.successRate([
      run(1),
      run(2, { state: "Failed" }),
      run(3, { state: "Blocked" }),
    ]),
    33,
  );
});

test("latest returns the newest runs and keeps the input order", () => {
  const runs = [run(3), run(1), run(2)];
  assert.deepEqual(ids(stats.latest(runs, 2)), [3, 2]);
  assert.deepEqual(ids(runs), [3, 1, 2]);
});

test("page starts at 1 and returns full pages", () => {
  const runs = [1, 2, 3, 4, 5].map((id) => run(id));
  assert.deepEqual(ids(stats.page(runs, 1, 2)), [1, 2]);
  assert.deepEqual(ids(stats.page(runs, 2, 2)), [3, 4]);
  assert.deepEqual(ids(stats.page(runs, 3, 2)), [5]);
});

test("countFor separates pull requests and sees new runs", () => {
  const runs = [
    run(1),
    run(2),
    run(3, { number: 8 }),
    run(4, { repo: "org/b" }),
  ];
  assert.equal(stats.countFor(runs, "org/a", 7), 2);
  assert.equal(stats.countFor(runs, "org/a", 8), 1);
  assert.equal(stats.countFor([...runs, run(5)], "org/a", 7), 3);
  assert.equal(stats.countFor([], "org/a", 7), 0);
});

test("loadRuns reads the snapshot and reports failures", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ runs: [run(1), run(2, { repo: "org/b" })] }),
  );
  assert.deepEqual(ids(await stats.loadRuns("org/a")), [1]);
  assert.equal(fetch.mock.calls[0].arguments[0], "/api/v1/snapshot");
  fetch.mock.mockImplementation(async () =>
    Response.json({ runs: [] }, { status: 500 }),
  );
  await assert.rejects(stats.loadRuns("org/a"));
  fetch.mock.mockImplementation(async () => {
    throw new TypeError("offline");
  });
  await assert.rejects(stats.loadRuns("org/a"), /offline/);
});

test("highlight escapes the title and matches the term literally", () => {
  const mark = (title, term) => stats.highlight(run(1, { title }), term);
  assert.equal(
    mark("Fix foo, foo", "foo"),
    "Fix <mark>foo</mark>, <mark>foo</mark>",
  );
  assert.equal(
    mark("<img src=x onerror=alert(1)> foo", "foo"),
    "&lt;img src=x onerror=alert(1)&gt; <mark>foo</mark>",
  );
  assert.equal(mark("a <b> c", "<b>"), "a <mark>&lt;b&gt;</mark> c");
  assert.equal(mark("Q&A amp", "amp"), "Q&amp;A <mark>amp</mark>");
  assert.equal(mark("fix(ui)", "("), "fix<mark>(</mark>ui)");
  assert.equal(mark("a & b", ""), "a &amp; b");
  assert.equal(mark(null, "foo"), "");
});

test("averageAge is in minutes over all runs", () => {
  const runs = [run(1, { created: 940 }), run(2, { created: 880 })];
  assert.equal(stats.averageAge(runs, 1_000_000), 1.5);
  assert.equal(stats.averageAge([]), 0);
});

test("byRepo groups all runs", () => {
  const groups = stats.byRepo([run(1), run(2, { repo: "org/b" }), run(3)]);
  assert.deepEqual([...groups.keys()], ["org/a", "org/b"]);
  assert.deepEqual(ids(groups.get("org/a")), [1, 3]);
  assert.deepEqual(ids(groups.get("org/b")), [2]);
});

test("needsAttention flags approval and uncertain runs", () => {
  for (const [state, expected] of [
    ["Awaiting approval", true],
    ["Uncertain", true],
    ["Done", false],
  ])
    assert.equal(stats.needsAttention(run(1, { state })), expected);
});

test("retryAll retries run IDs one after another", async () => {
  const seen = [];
  let active = 0;
  const count = await stats.retryAll(
    [run(11), run(12), run(13)],
    async (id) => {
      assert.equal(++active, 1);
      seen.push(id);
      await new Promise(setImmediate);
      active--;
      return id !== 12;
    },
  );
  assert.equal(count, 2);
  assert.deepEqual(seen, [11, 12, 13]);
});

test("duration formats hours and padded minutes", () => {
  assert.equal(stats.duration(3900), "1h 05m");
  assert.equal(stats.duration(5400), "1h 30m");
  assert.equal(stats.duration(59), "0h 00m");
});

test("unique keeps the first run of each ID and the input", () => {
  const first = run(1);
  const runs = [first, run(1), run(1), run(2), run(3), run(2)];
  const result = stats.unique(runs);
  assert.deepEqual(ids(result), [1, 2, 3]);
  assert.equal(result[0], first);
  assert.equal(runs.length, 6);
});

test("busiestDay counts calendar days, not weekdays", () => {
  const at = (day, hour) => new Date(2026, 0, day, hour).getTime() / 1000;
  const runs = [at(5, 1), at(5, 12), at(5, 23), at(6, 0), at(12, 12)].map(
    (created, id) => run(id, { created }),
  );
  assert.equal(stats.busiestDay(runs), 3);
  assert.equal(stats.busiestDay([]), 0);
});
