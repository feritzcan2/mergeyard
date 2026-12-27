import { personal, desktop } from "./subscription-fixture.mjs";
import assert from "node:assert/strict";

export async function watchSetup(t, provider = "claude", shape) {
  const repo = "org/billing";
  const pr = {
    number: 1,
    title: "Tax rounding",
    state: "open",
    draft: false,
    user: { login: "dev" },
    head: { sha: "a".repeat(40), repo: { full_name: repo } },
    base: { sha: "b".repeat(40) },
    changed_files: 1,
  };
  const calls = [];
  const api = await personal(t, {}, (req, res) => {
    calls.push(req.method + " " + req.url);
    res.end(
      JSON.stringify(
        req.url.includes("/pulls?")
          ? [pr, { ...pr, number: 2, draft: true }]
          : req.url.includes("/files?")
            ? [{ filename: "tax.cs", patch: "+rate" }]
            : pr,
      ),
    );
  });
  const actor = await desktop(api);
  const { cookie } = actor;
  await api.call("projects", { repo });
  const agent = {
    provider,
    model: "default",
    expertise: "Review tax calculations.",
    draftPaths: [],
  };
  await api.call("agents", { version: 0, name: "Accountant", agent });
  const workflow = {
    repo,
    version: 0,
    flow: {
      entry: "check",
      steps: [
        {
          id: "check",
          name: "Tax check",
          agent: "read",
          actor: (await api.snapshot()).agents[0].id,
          instructions: "Review the rate.",
        },
      ],
    },
  };
  await shape?.(api, agent, workflow.flow);
  await api.call("workflows", workflow);
  await api.action(
    provider,
    "login",
    { attempt: crypto.randomUUID() },
    204,
    cookie,
  );
  const { identity } = await api.get(provider, cookie);
  assert.ok(identity);
  await api.action(provider, "confirm", { identity }, 204, cookie);
  return {
    api,
    actor,
    repo,
    workflow,
    pr,
    calls,
    consent: { repo, version: 1, identity },
  };
}
