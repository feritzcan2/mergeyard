// Optional browser exercise for finding the author of a pull request in Slack.
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { found, start } from "./people-fixture.mjs";

test("browser — watch the agent look for an author, choose the person, change who looks", async (t) => {
  const f = await start(t, { 1: "octo", 2: "mona" });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const [name, ...value] = f.cookie.split("=");
  const { origin } = f.api();
  await context.addCookies([{ name, value: value.join("="), url: origin }]);
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const issues = [];
  page.on("pageerror", (error) => issues.push(error.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const shot = (name) =>
    page.screenshot({ path: "target/people-" + name + ".png", fullPage: true });

  // The step says who finds people, and that the agent is looking right now.
  await page.goto(origin + "/#/projects/org%2Frepo/workflow");
  const card = page.locator(".line-card").filter({
    has: page.getByRole("button", { name: /^Step 1: Tell the author/ }),
  });
  await card.getByText("Agent finds new people").waitFor();
  await card.getByText("To the task’s developer").waitFor();
  assert.equal(await card.getByText("Includes").count(), 0);
  await card.screenshot({ path: "target/people-card.png" });
  let answer;
  const gate = new Promise((open) => (answer = open));
  f.api().computer.events = () => [
    {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "I will search Slack for the address first." },
        ],
      },
    },
  ];
  f.mock.answer = () => gate;
  f.push(1, "one");
  await card.getByText("1 finding the author in Slack").waitFor();
  await card.click();
  await page.locator(".wfDetail summary", { hasText: "Access" }).click();
  await page
    .locator("dd")
    .getByText(/People finder looks for them first/)
    .waitFor();
  await shot("map");

  // Its run shows the agent while it looks.
  const waiting = await f.until((s) => s.runs[0]?.state === "Waiting");
  await page.goto(origin + "/#/runs/local/" + waiting.runs[0].id);
  await page.getByText("Finding person").first().waitFor();

  await page.getByText("I will search Slack for the address first.").waitFor();
  await shot("run");
  await page.goto(origin + "/#/developers");
  const people = page.getByRole("region", { name: "Developers" });
  await people.getByText("Looking for them…").waitFor();
  answer({
    use: [
      [
        "answer",
        {
          reason: "Two people are called Ada",
          candidates: [
            { person: "U10001", reason: "Same first name" },
            { person: "U10002", reason: "Same team" },
          ],
        },
      ],
    ],
  });
  await people.getByText("Not certain").waitFor();
  await people.getByText("Two people are called Ada.").waitFor();
  await shot("unsure");

  // Problems offers the same people. One click settles it.
  await page.goto(origin + "/#/problems");
  await button("It is Alan").waitFor();
  await shot("problems");
  await button("It is Alan").click();
  await button("It is Alan").waitFor({ state: "detached" });
  f.mock.answer = () => found("U10001");
  f.push(2, "two");
  const done = await f.ended("two");
  await page.goto(origin + "/#/runs/local/" + f.run(done, "two").id);
  await page.getByText(/Sent to Ada Lovelace in Slack/).waitFor();
  await shot("sent");
  await page.goto(origin + "/#/developers");
  await people.getByText("Slack: Alan · Linked by hand").waitFor();
  await people
    .getByText("Slack: Ada Lovelace · Found by the agent · same e-mail address")
    .waitFor();

  // Only chosen developers start automation. Both start off.
  const who = people.getByLabel("Start automation for");
  assert.equal(await people.getByRole("switch").count(), 0);
  await who.selectOption("only");
  await people.getByText("Every developer is off").waitFor();
  f.push(1, "held");
  await people.getByText("Turning on starts 1 open pull request").waitFor();
  await people.getByRole("switch", { name: "octo" }).check();
  await people
    .getByText("Every developer is off")
    .waitFor({ state: "detached" });
  await f.ended("held");
  await shot("developers");
  await page.setViewportSize({ width: 390, height: 820 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  );
  await shot("developers-390");
  await page.setViewportSize({ width: 1280, height: 900 });
  await shot("list");
  await page.setViewportSize({ width: 390, height: 820 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  );
  await shot("list-390");
  await page.setViewportSize({ width: 1280, height: 900 });

  // Somebody else can look, or nobody.
  const finder = people.getByLabel("Finds people in Slack");
  await finder.selectOption("Nobody");
  await people
    .getByText("Authors who are not linked get no messages.")
    .waitFor();
  await page.goto(origin + "/#/projects/org%2Frepo/workflow");
  await card.waitFor();
  assert.equal(await card.getByText("Agent finds new people").count(), 0);
  assert.deepEqual(issues, []);
});
