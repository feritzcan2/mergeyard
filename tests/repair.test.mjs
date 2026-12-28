// A step that cannot do its work because of its computer, and the repair of it.
import test from "node:test";
import assert from "node:assert/strict";
import { agents } from "./agent-fixture.mjs";

const say = (value) => ({ say: JSON.stringify(value) });
const missing = say({ technicalError: "The program tool is missing." });
const repairs = (turn) => turn.system.startsWith("You are Assistant");
const about = (turn) => JSON.parse(turn.prompt.slice(turn.prompt.indexOf("{")));

/** A project whose steps need the program `tool`. `install` is the command that
 * puts it where only a new login shell finds it. */
async function project(t, steps, agent) {
  let api;
  const install = () =>
    `mkdir -p "${api.dir}/new" && printf '#!/bin/sh\\necho it works\\n' > "${api.dir}/new/tool" && chmod +x "${api.dir}/new/tool"
printf '#!/bin/sh\\nPATH="${api.dir}/new:$PATH" exec /bin/sh -c "$2"\\n' > "${api.dir}/bin/shell"`;
  api = await agents(t, { agent: (turn) => agent(turn, install) });
  await api.json("agents", {
    version: 0,
    name: "Developer",
    agent: { model: "default", expertise: "Engineer" },
  });
  const actor = (await api.get("snapshot")).agents[0].id;
  const flow = {
    entry: steps[0].id,
    steps: steps.map((step) => ({
      name: step.id,
      ...(step.type !== "command" && { actor }),
      ...step,
    })),
  };
  await api.json("workflows", { repo: "org/repo", version: 0, flow });
  const { number } = api.github.open("feature");
  let count = 0;
  const start = async (step = steps[0].id) => {
    await api.json(
      "step-trials",
      {
        key: "repair-trial-" + ++count,
        repo: "org/repo",
        number,
        version: 1,
        step,
        approve: true,
      },
      200,
    );
    return count;
  };
  return { api, start, run: async (step) => api.ended(await start(step)) };
}

test("an agent goes on after Assistant installed what was missing", async (t) => {
  const { api, run } = await project(
    t,
    [
      { id: "review", type: "read", instructions: "Run tool" },
      { id: "code", type: "write", instructions: "Use tool" },
    ].map((step, i, all) => ({ ...step, yes: all[i + 1]?.id })),
    (turn, install) => {
      if (repairs(turn)) {
        if (turn.out === undefined) return { run: install() };
        return say({ solved: true, report: "Installed tool 1.0." });
      }
      if (turn.out === undefined) return { run: "tool" };
      if (turn.code) return missing;
      const report = "It said " + turn.out.trim();
      return turn.system.startsWith("You review")
        ? say({ answer: true, report })
        : { say: report };
    },
  );
  const review = await run("review");
  assert.equal(review.state, "Done", review.result);
  assert.equal(review.result, "It said it works");
  assert.equal(review.repair, "Installed tool 1.0.");
  const [first, repair, next] = api.turns;
  assert.equal(api.turns.length, 3);
  assert.match(first.system, /"technicalError"/);
  const { runsIn, answers, operatorWrote, outsideAllowed, ...known } =
    about(repair);
  assert.equal(outsideAllowed, false);
  assert.deepEqual([answers, operatorWrote], [[], null]);
  assert.equal(runsIn.online, true);
  assert.deepEqual(runsIn.now, { way: "folder", settings: {} });
  assert.deepEqual(known, {
    problem: "The program tool is missing.",
    earlierRepairs: [],
    step: { name: "review", type: "read", instructions: "Run tool" },
  });
  // The same conversation, with the environment as it is now.
  assert.equal(next.system, first.system);
  assert.match(next.prompt, /was repaired.*Installed tool 1\.0\./);
  assert.match(
    api.db(
      "select group_concat(title,'|') from agent_activity where kind like 'repair%'",
    ),
    /^The program tool is missing\.\|Installed tool 1\.0\.$/,
  );

  // Nothing is missing any more, so a coding step needs no repair.
  const code = await run("code");
  assert.match(code.result, /^It said it works/);
  assert.equal(code.repair, null);
  assert.equal(api.turns.length, 4);
});

test("a coding step reports a technical error instead of a No", async (t) => {
  const { api, run } = await project(
    t,
    [{ id: "code", type: "write", instructions: "Use tool" }],
    (turn) =>
      repairs(turn)
        ? say({ solved: false, report: "A person has to accept the licence." })
        : { say: "I looked everywhere.\n\n```json\n" + missing.say + "\n```" },
  );
  const stopped = await run();
  assert.equal(stopped.state, "Blocked");
  assert.equal(
    stopped.result,
    "The program tool is missing.\n\nAssistant could not repair it: A person has to accept the licence.",
  );
  assert.equal(stopped.repair, null);
  assert.equal(api.turns.length, 2);

  // The next repair knows what the last one found.
  await run();
  const [known] = about(api.turns[3]).earlierRepairs;
  assert.equal(known.report, "A person has to accept the licence.");
  assert.equal(known.solved, false);
});

test("a script runs again in a clean checkout, and only once", async (t) => {
  let works = true;
  const { api, run } = await project(
    t,
    [
      {
        id: "check",
        type: "command",
        instructions:
          'for i in $(seq 3000); do echo "line $i"; done\n[ ! -e left ] || exit 10\ntouch left; echo changed > note.txt\ntool',
      },
    ],
    (turn, install) => {
      if (turn.out === undefined)
        return works ? { run: install() } : { run: "true" };
      return say({ solved: true, report: "Installed tool." });
    },
  );
  works = false;
  const stopped = await run();
  assert.equal(stopped.state, "Blocked");
  assert.match(
    stopped.result,
    /^Execution stopped with status 127\. Assistant repaired something, and it still fails: Installed tool\.\nline 1\n/,
  );
  assert.equal(api.turns.length, 1);
  const { problem, problemFile, step } = about(api.turns[0]);
  assert.match(problem, /^Execution stopped with status 127\.\nline 1\n/);
  assert.match(problem, /tool: (command )?not found\n?$/);
  assert.equal(problemFile, "problem.txt");
  assert.match(
    api.turns[0].prompt,
    /The files that it names are in \/.*given\./,
  );
  assert.equal(step.type, "command");

  works = true;
  const passed = await run();
  assert.equal(passed.state, "Done", passed.result.slice(0, 300));
  assert.match(passed.result, /\nit works\n+Command decision: yes$/);
  assert.equal(passed.repair, "Installed tool.");
});

test("a computer gets one repair at a time", async (t) => {
  let now = 0;
  let most = 0;
  // The first repair goes on until the second job waits for it.
  let release;
  const waited = new Promise((r) => (release = r));
  const { api, start } = await project(
    t,
    [{ id: "check", type: "command", instructions: "tool" }],
    async (turn, install) => {
      if (turn.out !== undefined) {
        now--;
        return say({ solved: true, report: "Installed tool." });
      }
      most = Math.max(most, ++now);
      await waited;
      return { run: install() };
    },
  );
  const ids = [await start(), await start()];
  await api.wait("the second job", (runs) =>
    runs.some((r) => /^Waiting for another repair on /.test(r.result ?? "")),
  );
  release();
  for (const id of ids) assert.equal((await api.ended(id)).state, "Done");
  assert.equal(most, 1);
  assert.equal(about(api.turns[1]).earlierRepairs.length, 1);
});

test("Assistant asks for a secret, and the answer starts the step again", async (t) => {
  const ask = {
    question: "Which token opens the feed?",
    values: [
      { name: "FEED_LOGIN", label: "Token", form: "User=me;Password=<token>" },
    ],
  };
  const { api, run } = await project(
    t,
    [{ id: "review", type: "read", instructions: "Use the feed" }],
    (turn) => {
      if (repairs(turn))
        return say({ solved: false, report: "No sign-in to the feed.", ask });
      if (turn.out === undefined) return { run: 'echo "${#FEED_LOGIN}"' };
      return turn.out.trim() === "0"
        ? missing
        : say({ answer: true, report: "Length " + turn.out.trim() });
    },
  );
  const stopped = await run();
  assert.equal(stopped.state, "Blocked");
  assert.equal(stopped.ask.question, ask.question);
  assert.equal(stopped.ask.report, "No sign-in to the feed.");
  assert.equal(stopped.ask.values[0].name, "FEED_LOGIN");
  const provide = (body, status) =>
    api.json("runs/" + stopped.id + "/provide", body, status);
  await provide({ values: {} }, 400);
  await provide({ values: { FEED_LOGIN: "s3cret-token", OTHER: "x" } }, 400);
  const res = await provide({ values: { FEED_LOGIN: "s3cret-token" } }, 200);
  const next = typeof res.json === "function" ? await res.json() : res;
  assert.notEqual(next.run, stopped.id);
  const done = await api.ended(next.run);
  assert.equal(done.state, "Done", done.result);
  assert.equal(done.result, "Length " + "User=me;Password=s3cret-token".length);
  // A question is answered once, and the secret is in no table and no prompt.
  await provide({ values: { FEED_LOGIN: "s3cret-token" } }, 409);
  assert.match(
    api.db("select answer from repair_asks"),
    /The variable FEED_LOGIN is saved/,
  );
  assert.doesNotMatch(JSON.stringify(api.turns), /s3cret-token/);
});

test("an answer in words reaches the next repair", async (t) => {
  let asked = 0;
  const { api, run } = await project(
    t,
    [{ id: "review", type: "read", instructions: "Run tool" }],
    (turn, install) => {
      if (repairs(turn)) {
        if (!about(turn).answers.length) {
          asked++;
          return say({
            solved: false,
            report: "The licence is not accepted.",
            ask: { question: "Do you accept the licence?" },
          });
        }
        if (turn.out === undefined) return { run: install() };
        return say({ solved: true, report: "Installed tool 1.0." });
      }
      if (turn.out === undefined) return { run: "tool" };
      return turn.code ? missing : say({ answer: true, report: "Fine" });
    },
  );
  const stopped = await run();
  const res = await api.json(
    "runs/" + stopped.id + "/provide",
    { answer: "Yes, I do" },
    200,
  );
  const next = typeof res.json === "function" ? await res.json() : res;
  const done = await api.ended(next.run);
  assert.equal(done.state, "Done", done.result);
  assert.equal(asked, 1);
  const [known] = api.turns
    .filter(repairs)
    .map((turn) => about(turn).answers)
    .at(-1);
  assert.equal(known.question, "Do you accept the licence?");
  assert.equal(known.answer, "Yes, I do");
});
