import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import { assistantServer } from "./assistant-fixture.mjs";

test("Library · editing a saved step far down the list reveals its form on mobile", async (t) => {
  const api = await assistantServer(t);
  await api.call("projects", { repo: "org/example" });
  for (let n = 1; n <= 12; n++)
    await api.call("profiles", {
      name: `Saved command ${String(n).padStart(2, "0")}`,
      version: 0,
      step: {
        id: "command",
        name: `Saved command ${n}`,
        type: "command",
        instructions: `echo command-${n}`,
      },
    });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const [name, value] = api.cookie.split("=");
  for (const width of [390, 768]) {
    const page = await browser.newPage({
      viewport: { width, height: 720 },
      isMobile: true,
      hasTouch: true,
    });
    page.setDefaultTimeout(7500);
    await page.context().addCookies([{ url: api.origin, name, value }]);
    await page.goto(api.origin + "/#/agents");
    await page
      .getByRole("button", { name: "Edit saved step", exact: true })
      .last()
      .tap();
    const editor = page.locator("form.agentEdit");
    await editor.waitFor();
    const heading = editor.getByRole("heading");
    assert.ok(
      await heading.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return el.contains(
          document.elementFromPoint(
            box.x + box.width / 2,
            box.y + box.height / 2,
          ),
        );
      }),
      `The saved step editor must be in view at ${width}px`,
    );
    assert.equal(
      await editor.locator('textarea[name="instructions"]').inputValue(),
      "echo command-12",
    );
    await editor.getByRole("button", { name: "Cancel", exact: true }).tap();
    assert.equal(
      (await api.snapshot()).profiles.every((profile) => profile.version === 1),
      true,
    );
    await page.close();
  }
});
