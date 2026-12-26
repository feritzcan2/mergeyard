import { chromium } from "playwright-core";
import { server } from "./fixture.mjs";
import test from "node:test";
import { createServer } from "node:http";
import assert from "node:assert/strict";
test("browser — pair, trial, access problem and successful retry", async (t) => {
  let fail = true;
  const mock = createServer((req, res) => {
    if (req.url === "/v1/messages") {
      if (fail) res.writeHead(401);
      return res.end(
        JSON.stringify({
          stop_reason: "end_turn",
          content: [{ text: "Review passed." }],
        }),
      );
    }
    res.end(
      JSON.stringify(
        req.url.includes("/files")
          ? [{ filename: "src/a.ts", patch: "+1" }]
          : {
              title: "Handle interrupted payments",
              head: { sha: "abc" },
              base: { sha: "def" },
              changed_files: 1,
            },
      ),
    );
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  t.after(() => mock.close());
  const { origin, code } = await server(t, {
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
    MERGEYARD_ANTHROPIC_KEY: "test",
    MERGEYARD_MODEL: "test",
  });
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  await page.goto(origin);
  await page.getByLabel("Pairing code").fill(code);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByRole("button", { name: "Run trial" }).first().click();
  await page.getByLabel("GitHub repository").fill("org/repo");
  await page.getByLabel("Pull request number").fill("808");
  await page.getByText("Start review").click();
  await page.getByText("Blocked").first().waitFor();
  await page.getByRole("button", { name: /Problems/ }).click();
  await page.getByText(/Review unavailable/).waitFor();
  fail = false;
  await page.getByText("Retry trial").click();
  await page.getByText("Start review").click();
  await page.getByText("Review passed.").waitFor();
  await page.screenshot({ path: "target/review.png" });
  assert.deepEqual(errors, []);
});
