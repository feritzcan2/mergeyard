import { test } from "node:test";
import assert from "node:assert/strict";
import { pageHash, pages, route } from "../ui/routes.ts";
test("P08 — old screen links, malformed and ambiguous run IDs", () => {
  for (const [path, name] of Object.entries({
    team: "Agents",
    "team/agents": "Agents",
    "team/members": "Members",
    "team/runtimes": "Computers",
    accounts: "Computers",
    github: "GitHub",
    slack: "Slack",
    "integrations/slack": "Slack",
    work: "Runs",
    computers: "Computers",
    developers: "Developers",
    runtime: "Runtime",
    "projects/proj/workflow": "Workflow",
    "projects/proj/settings": "Settings",
    "projects/proj/settings/run-environment": "Settings",
    "projects/proj/requests": "Runs",
    requests: "Runs",
    projects: "Runs",
    setup: "Setup",
    "add-project": "Setup",
    health: "Health",
  }))
    assert.equal(pages[route("#/" + path).page], name);
  for (const id of ["42", "proj/check/42", "local/no", "%Z", "local/0"])
    assert.equal(route("#/runs/" + id).unresolved, true);
  assert.equal(route("#/runs/local/42").run, 42);
  assert.equal(route("#/runs/slack/6").request, 6);
  assert.equal(route("#/runs/slack/6").run, undefined);
  assert.equal(route("#/runs/slack/x").unresolved, true);
  // The former list of Slack requests is Runs, narrowed to them.
  for (const path of ["requests", "projects/a%2Fb/requests"])
    assert.equal(route("#/" + path).slack, true);
  assert.equal(route("#/runs").slack, false);
  const slack = route(pageHash(0, "a/b", true));
  assert.deepEqual([slack.page, slack.repo, slack.slack], [0, "a/b", true]);
  assert.equal(pageHash(6, "a/b"), "#/settings?project=a%2Fb");
});
