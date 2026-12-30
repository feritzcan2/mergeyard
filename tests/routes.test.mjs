import { test } from "node:test";
import assert from "node:assert/strict";
import { pageHash, pages, route, taskHash } from "../ui/routes.ts";
test("P08 — page links, malformed and ambiguous run IDs", () => {
  for (const [path, name] of Object.entries({
    agents: "Agents",
    members: "Members",
    github: "GitHub",
    slack: "Slack",
    computers: "Computers",
    developers: "Developers",
    runtime: "Runtime",
    "projects/proj/workflow": "Workflow",
    "projects/proj/settings": "Settings",
    "projects/proj/settings/run-environment": "Settings",
    projects: "Runs",
    setup: "Setup",
    health: "Health",
  }))
    assert.equal(pages[route("#/" + path).page], name);
  for (const id of ["42", "proj/check/42", "local/no", "%Z", "local/0"])
    assert.equal(route("#/runs/" + id).unresolved, true);
  assert.equal(route("#/runs/local/42").run, 42);
  assert.equal(route("#/runs/slack/6").request, 6);
  assert.equal(route("#/runs/slack/6").run, undefined);
  assert.equal(route("#/runs/slack/x").unresolved, true);
  assert.equal(pages[route("#/tasks?project=a%2Fb").page], "Tasks");
  assert.equal(route(taskHash(5, "a/b")).task, 5);
  assert.equal(route(taskHash(5, "a/b")).repo, "a/b");
  assert.equal(route("#/tasks/0").unresolved, true);
  assert.equal(route("#/runs").slack, false);
  const slack = route(pageHash(0, "a/b", true));
  assert.deepEqual([slack.page, slack.repo, slack.slack], [0, "a/b", true]);
  assert.equal(pageHash(6, "a/b"), "#/settings?project=a%2Fb");
});
