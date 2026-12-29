// Builds the public website from this folder and the guides in docs/.
// SITE_URL is the address that search engines should know.
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Marked } from "marked";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const read = (path) => readFileSync(here(path), "utf8");
const site = (process.env.SITE_URL ?? "https://yard.termloop.ai").replace(/\/$/, "");
const repository = "https://github.com/feritzcan2/mergeyard";
const escape = (text) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

rmSync(here("dist"), { recursive: true, force: true });
mkdirSync(here("dist/docs"), { recursive: true });
cpSync(here("style.css"), here("dist/style.css"));
cpSync(here("stills"), here("dist/images/stills"), { recursive: true });
for (const name of ["demo", "describe", "slack-news", "slack-to-production"])
  cpSync(here(`../docs/images/${name}.webp`), here(`dist/images/${name}.webp`));
for (const name of ["favicon.svg", "mergeyard-logo-dark.svg", "mergeyard-social-preview.png"])
  cpSync(here(`../docs/brand/${name}`), here(`dist/${name}`));
const font = "node_modules/@fontsource-variable/space-grotesk";
cpSync(here(`${font}/files/space-grotesk-latin-wght-normal.woff2`), here("dist/space-grotesk.woff2"));
cpSync(here(`${font}/LICENSE`), here("dist/space-grotesk-license.txt"));

const groups = [
  ["Start", ["install", "workflows", "steps"]],
  ["Connect", ["github", "slack", "jira", "computers", "containers"]],
  ["Operate", ["server", "maintenance", "troubleshooting", "development"]],
];
const listed = groups.flatMap(([, names]) => names);
for (const file of readdirSync(here("../docs")))
  if (file.endsWith(".md") && !listed.includes(file.slice(0, -3)))
    throw new Error(`docs/${file} is missing in the groups of site/build.mjs.`);

const page = ({ path, title, description, body, kind, extra = "" }) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<meta name="description" content="${escape(description)}">
<link rel="canonical" href="${site}${path}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="MergeYard">
<meta property="og:title" content="${escape(title)}">
<meta property="og:description" content="${escape(description)}">
<meta property="og:url" content="${site}${path}">
<meta property="og:image" content="${site}/mergeyard-social-preview.png">
<meta name="twitter:card" content="summary_large_image">
<meta name="theme-color" content="#101329">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="preload" href="/space-grotesk.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/style.css">
${extra}</head>
<body class="${kind}">
<a class="skip" href="#main">Skip to content</a>
<header class="top">
<a class="logo" href="/"><img src="/mergeyard-logo-dark.svg" alt="MergeYard" width="164" height="36"></a>
<nav aria-label="Main"><a href="/docs/install">Install</a><a href="/docs/workflows">Guides</a><a href="${repository}">GitHub</a></nav>
</header>
${body}
<footer class="ground">
<p>MergeYard is open source under the <a href="${repository}/blob/development/LICENSE">Apache License 2.0</a>. Made by the maker of <a href="https://termloop.ai">TermLoop</a>.</p>
<nav aria-label="Footer"><a href="${repository}/issues">Issues</a><a href="${repository}/discussions">Discussions</a><a href="${repository}/security/advisories/new">Report a vulnerability</a></nav>
</footer>
</body>
</html>
`;

/** The name that GitHub gives to a heading, so that links in docs/ work here too. */
const anchor = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}_\- ]/gu, "").replaceAll(" ", "-");
const plain = (html) =>
  html.replace(/<[^>]+>/g, "").replaceAll("&quot;", '"').replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
const address = (href) => {
  if (/^([a-z]+:|#)/.test(href)) return href;
  const guide = href.match(/^([a-z-]+)\.md(#.*)?$/);
  if (guide) return `/docs/${guide[1]}${guide[2] ?? ""}`;
  return `${repository}/blob/development/${href.replace(/^\.\.\//, "")}`;
};
const markdown = new Marked({
  renderer: {
    heading({ tokens, depth }) {
      const html = this.parser.parseInline(tokens);
      return `<h${depth} id="${anchor(plain(html))}">${html}</h${depth}>\n`;
    },
    link({ href, tokens }) {
      return `<a href="${escape(address(href))}">${this.parser.parseInline(tokens)}</a>`;
    },
    blockquote({ tokens }) {
      const html = this.parser.parse(tokens);
      return `<aside class="note">${html.replace(/\[!(WARNING|NOTE|TIP|IMPORTANT|CAUTION)\]\s*(<br>)?/, "")}</aside>\n`;
    },
  },
});

const guides = listed.map((name) => {
  const html = markdown.parse(read(`../docs/${name}.md`));
  const title = plain(html.match(/<h1[^>]*>(.*?)<\/h1>/s)[1]);
  const first = plain(html.replace(/<aside[\s\S]*?<\/aside>/g, "").match(/<p>([\s\S]*?)<\/p>/)[1]).replace(/\s+/g, " ");
  const description = first.length > 160 ? `${first.slice(0, 157).replace(/\s\S*$/, "")}…` : first;
  return { name, html: html.replace(/<table>/g, '<div class="wide" tabindex="0"><table>').replace(/<\/table>/g, "</table></div>"), title, description };
});
const menu = (current) =>
  groups.map(([label, names]) => `<h2>${label}</h2><ul>${names.map((name) => {
    const { title } = guides.find((guide) => guide.name === name);
    return `<li><a href="/docs/${name}"${name === current ? ' aria-current="page"' : ""}>${escape(title)}</a></li>`;
  }).join("")}</ul>`).join("");
for (const { name, html, title, description } of guides)
  writeFileSync(here(`dist/docs/${name}.html`), page({
    path: `/docs/${name}`,
    title: title.includes("MergeYard") ? title : `${title} | MergeYard`,
    description,
    kind: "guide",
    body: `<div class="columns"><nav class="menu" aria-label="Guides"><details><summary>Guides</summary>${menu(name)}</details></nav>
<main id="main">${html}<p class="edit"><a href="${repository}/blob/development/docs/${name}.md">This page on GitHub</a></p></main></div>`,
  }));

const about = "Self-hosted AI code review and pull request automation. Agents review, fix and test your pull requests with Claude Code and Codex, on computers you control.";
const facts = {
  "@context": "https://schema.org", "@type": "SoftwareApplication", name: "MergeYard", description: about, url: site,
  applicationCategory: "DeveloperApplication", operatingSystem: "macOS, Windows, Linux",
  license: "https://www.apache.org/licenses/LICENSE-2.0", offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
};
writeFileSync(here("dist/index.html"), page({
  path: "/", title: "MergeYard: self-hosted AI code review that fixes and tests pull requests", description: about, kind: "home",
  body: read("home.html").replaceAll("{{repository}}", repository),
  extra: `<script type="application/ld+json">${JSON.stringify(facts)}</script>\n`,
}));
writeFileSync(here("dist/404.html"), page({
  path: "/404", title: "Page not found | MergeYard", description: about, kind: "lost",
  body: `<main id="main"><h1>Nothing is buried here</h1><p>This page does not exist. Go to the <a href="/">start page</a> or the <a href="/docs/install">guides</a>.</p></main>`,
  extra: '<meta name="robots" content="noindex">\n',
}));
writeFileSync(here("dist/robots.txt"), `User-agent: *\nAllow: /\nSitemap: ${site}/sitemap.xml\n`);
writeFileSync(here("dist/sitemap.xml"), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${["/", ...listed.map((name) => `/docs/${name}`)].map((path) => `<url><loc>${site}${path}</loc></url>`).join("\n")}\n</urlset>\n`);
console.log(`${guides.length + 1} pages for ${site} in site/dist`);
