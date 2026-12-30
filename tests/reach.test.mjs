// Jobs on the server come back to it at its own address, so it tries that.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { team } from "./sso-fixture.mjs";

// This name never leads anywhere.
const origin = "https://mergeyard.invalid";
const unreachable = async (api) =>
  (await api.get("snapshot", api.admin)).json().server.unreachable;

test("a server that cannot open its own address says so", async (t) => {
  const [api, coordinator] = await Promise.all([
    team(t, origin, { MERGEYARD_LOCAL: "1" }),
    team(t, origin),
  ]);
  let reason = null;
  for (let i = 0; i < 300 && !reason; i++) {
    await delay(100);
    reason = await unreachable(api);
  }
  assert.ok(reason, "No warning");
  // Its jobs run elsewhere, so its own network does not matter.
  assert.equal(await unreachable(coordinator), null);
});
