import { build } from "esbuild";
await build({
  entryPoints: ["ui/app.tsx"],
  bundle: true,
  outfile: "dist/app.js",
  jsx: "automatic",
  minify: true,
  target: "safari16",
  define: { "process.env.NODE_ENV": '"production"' },
});
