// The documentation links to pages that exist and names what the app shows.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const pages = [
  "README.md",
  ...readdirSync(join(root, "docs"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => join("docs", name)),
];
const read = (path) => readFileSync(join(root, path), "utf8");
/** The text without code, which may hold anything. */
const prose = (path) => read(path).replace(/^```[\s\S]*?^```/gm, "");

/** The names that GitHub gives to the headings of a page. */
const anchors = (path) =>
  prose(path)
    .split("\n")
    .filter((line) => /^#+ /.test(line))
    .map((line) =>
      line
        .replace(/^#+ /, "")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}_\- ]/gu, "")
        .replaceAll(" ", "-"),
    );

test("links in the documentation lead somewhere", () => {
  const broken = [];
  for (const page of pages) {
    const text = prose(page);
    const links = [
      ...text.matchAll(/\]\(([^)\s]+)\)/g),
      ...text.matchAll(/(?:href|src)="([^"]+)"/g),
    ].map((match) => match[1]);
    for (const link of links) {
      if (/^[a-z]+:/.test(link)) continue;
      const [file, anchor] = link.split("#");
      const target = file
        ? relative(root, join(root, dirname(page), file))
        : page;
      if (
        !existsSync(join(root, target)) ||
        (anchor && !anchors(target).includes(anchor))
      )
        broken.push(`${page}: ${link}`);
    }
  }
  assert.deepEqual(broken, []);
});

/** Bold names that are not in the app, by page. */
const others = {
  "docs/development.md": ["Apps"],
  "docs/github.md": ["Permissions & events", "Repository permissions"],
  "docs/install.md": ["Apps"],
};
/** Bold text that is a sentence and not a name. */
const sentence = (text) => /[.!?]$/.test(text);

test("names in bold are in the app", () => {
  const files = (folder) =>
    readdirSync(join(root, folder)).flatMap((name) => {
      const path = join(folder, name);
      return statSync(join(root, path)).isDirectory() ? files(path) : [path];
    });
  const plain = (text) =>
    text.replaceAll("’", "'").replaceAll("&amp;", "&").replace(/\s+/g, " ");
  const app = plain(
    ["ui", "src", "macos/src", "windows/src"]
      .flatMap(files)
      .filter((path) => /\.(tsx?|rs|txt|json|swift)$/.test(path))
      .map(read)
      .join("\n"),
  );
  const missing = [];
  for (const page of pages.filter((page) => page !== "README.md"))
    for (const [, bold] of prose(page).matchAll(/\*\*(.+?)\*\*/g))
      for (const name of sentence(bold) ? [] : bold.split(" → "))
        if (!others[page]?.includes(name) && !app.includes(plain(name)))
          missing.push(`${page}: ${name}`);
  assert.deepEqual([...new Set(missing)], []);
});
