// The way through another site with real cookies: HTTPS, __Host-, SameSite.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:https";
import { request } from "node:http";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { provider, team } from "./sso-fixture.mjs";

/** Does what the documentation asks of a proxy. */
async function proxy(t) {
  const dir = mkdtempSync(join(tmpdir(), "mergeyard-tls-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const [key, cert] = ["key.pem", "cert.pem"].map((name) => join(dir, name));
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"].concat([
      "-subj",
      "/CN=team.test",
      "-keyout",
      key,
      "-out",
      cert,
    ]),
    { stdio: "ignore" },
  );
  const to = { port: 0 };
  const front = createServer(
    { key: readFileSync(key), cert: readFileSync(cert) },
    (req, res) => {
      const headers = { ...req.headers, "x-forwarded-proto": "https" };
      const { url: path, method } = req;
      const inner = request(
        { host: "127.0.0.1", port: to.port, path, method, headers },
        (answer) => {
          res.writeHead(answer.statusCode, answer.rawHeaders);
          answer.pipe(res);
        },
      );
      inner.on("error", () => res.destroy());
      res.on("close", () => inner.destroy());
      req.pipe(inner);
    },
  );
  front.listen(0, "127.0.0.1");
  await once(front, "listening");
  t.after(() => {
    front.closeAllConnections();
    front.close();
  });
  return { to, origin: `https://team.test:${front.address().port}` };
}

test("people sign in with their company account and see what they were given", async (t) => {
  const corp = await provider(t);
  const { to, origin } = await proxy(t);
  const api = await team(t, origin);
  to.port = api.port;
  for (const repo of ["org/one", "org/two"])
    assert.equal((await api.post("projects", { repo }, api.admin)).status, 204);
  const browser = await chromium.launch({
    args: ["--host-resolver-rules=MAP team.test 127.0.0.1"],
  });
  t.after(() => browser.close());
  const errors = [];
  const open = async () => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    context.setDefaultTimeout(7500);
    context.on("weberror", (error) => errors.push(error.error().message));
    return context;
  };
  const button = (page, name) =>
    page.getByRole("button", { name, exact: true });

  const office = await open();
  const [name, value] = api.admin.split("=");
  await office.addCookies([
    { name, value, url: origin, secure: true, httpOnly: true },
  ]);
  const boss = await office.newPage();
  boss.on("dialog", (dialog) => dialog.accept());
  await boss.goto(origin + "/#/members");
  await button(boss, "Set up").click();
  assert.equal(
    await boss.getByLabel("Redirect address to register there").inputValue(),
    origin + "/sign-in/return",
  );
  await boss.getByLabel("Issuer address").fill(corp.issuer);
  await boss.getByLabel("Client ID").fill(corp.client);
  await boss.getByLabel("Client secret").fill("wrong");
  await button(boss, "Save and check").click();
  await boss.getByText("Nobody has signed in with a company account").waitFor();
  await button(boss, "Change").click();
  await boss.getByLabel("Client secret").fill(corp.secret);
  await button(boss, "Save and check").click();
  await button(boss, "Change").waitFor();

  const home = await open();
  const page = await home.newPage();
  await page.goto(origin);
  await button(page, "Sign in with company account").click();
  await page.getByRole("heading", { name: "Waiting for access" }).waitFor();
  await page.getByText("ada@corp.test").waitFor();

  // It appears on the open page of the administrator.
  const ada = boss.getByRole("article", { name: "Ada <b>" });
  await ada.getByText("Waiting for access").waitFor();
  assert(await ada.getByRole("button", { name: "Give access" }).isDisabled());
  await ada.getByLabel("org/two").check();
  if (process.env.MERGEYARD_SHOTS)
    await boss.screenshot({
      path: process.env.MERGEYARD_SHOTS + "/members.png",
    });
  await button(ada, "Give access").click();
  await button(ada, "Save").waitFor();

  await page.getByRole("link", { name: "Back to MergeYard" }).click();
  await button(page, "Sign in with company account").waitFor();
  if (process.env.MERGEYARD_SHOTS)
    await page.screenshot({ path: process.env.MERGEYARD_SHOTS + "/first.png" });
  await button(page, "Sign in with company account").click();
  await page.waitForURL((url) => url.origin === origin && url.pathname === "/");
  await page.getByRole("heading", { name: "Runs" }).first().waitFor();
  assert(!page.url().includes("code"));
  const cookies = await home.cookies(origin);
  assert.deepEqual(
    cookies.map((c) => [c.name, c.sameSite, c.secure, c.httpOnly]),
    [["__Host-mergeyard", "Strict", true, true]],
  );
  const mine = async () =>
    page.evaluate(async () => (await fetch("/api/v1/me")).json());
  assert.deepEqual((await mine()).repos, ["org/two"]);

  // A removal ends the open page at once.
  await button(ada, "Remove").click();
  await button(page, "Sign in with company account").waitFor();
  assert.deepEqual(errors, []);
});
