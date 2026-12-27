import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

test("A rule on an earlier result names the answer it waits for", async () => {
  const { outputFiles } = await build({
    entryPoints: ["ui/Workflow.tsx"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    loader: { ".css": "empty" },
    outdir: "unused",
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(process.cwd() + "/x.js");',
    },
  });
  const code = outputFiles.find((f) => f.path.endsWith(".js")).text;
  const { rulesText } = await import(
    "data:text/javascript;base64," + Buffer.from(code).toString("base64")
  );
  const text = (value, source) =>
    rulesText(
      {
        condition: {
          mode: "all",
          rules: [{ field: "outcome", op: "equals", value, step: "a" }],
        },
      },
      [{ id: "a", name: "Tests", ...source }],
    );
  const command = {
    type: "command",
    labels: { yes: "Passed", no: "Failed" },
  };
  assert.match(text("yes", command), /Result of Tests is “Passed”/);
  assert.match(text("no", command), /Result of Tests is “Failed”/);
  assert.match(text("no", { type: "approval" }), /is “Declined”/);
  assert.match(text("no", { type: "read" }), /is “No”/);
});
