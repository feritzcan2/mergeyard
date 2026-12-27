import { test } from "node:test";
import assert from "node:assert/strict";
import { pages, route } from "../ui/routes.ts";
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
    "projects/proj/workflow": "Workflow",
    "projects/proj/settings/run-environment": "Projects",
    "projects/proj/requests": "Requests",
    health: "Health",
  }))
    assert.equal(pages[route("#/" + path).page], name);
  for (const id of ["42", "proj/check/42", "local/no", "%Z", "local/0"])
    assert.equal(route("#/runs/" + id).unresolved, true);
  assert.equal(route("#/runs/local/42").run, 42);
  assert.equal(route("#/runs/slack/6").request, 6);
  assert.equal(route("#/runs/slack/6").run, undefined);
  assert.equal(route("#/runs/slack/x").unresolved, true);
});
