// Build an instrumented copy of the Tauri window. The production shell,
// engine, server routes and browser bundle have no test hooks.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

export async function runWindow(api, exercise, input, openings = 1) {
  assert.equal(process.platform, "darwin");
  assert.match(api.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const home = await mkdtemp("/private/tmp/mw-");
  const source = join(home, "window");
  const target = resolve(process.env.CARGO_TARGET_DIR ?? "target");
  try {
    await mkdir(source);
    for (const entry of [
      "assets",
      "icons",
      "src",
      "build.rs",
      "Cargo.lock",
      "tauri.conf.json",
    ]) {
      await cp(join("macos", entry), join(source, entry), { recursive: true });
    }
    const manifest = await readFile("macos/Cargo.toml", "utf8");
    await writeFile(
      join(source, "Cargo.toml"),
      manifest +
        '\n[[bin]]\nname = "mergeyard-window-test"\npath = "src/main.rs"\n',
    );
    const entry = join(source, "src/main.rs");
    const app = await readFile(entry, "utf8");
    const original = ".on_navigation(move |next|next.origin()==allowed)";
    assert.ok(app.includes(original));
    const probe = [
      '.initialization_script(include_str!("exercise.js"))',
      ".on_navigation(move |next| {",
      "  if next.origin()!=allowed { return false; }",
      '  if let Some(result)=next.path().strip_prefix("/__test_result/") {',
      '    println!("result={result}");',
      "    std::process::exit(0);",
      "  }",
      "  true",
      "})",
    ].join("\n");
    await writeFile(entry, app.replace(original, probe));
    await writeFile(
      join(source, "src/exercise.js"),
      [
        "if (window === window.top && location.origin === " +
          JSON.stringify(api.origin) +
          ") {",
        "const report = msg => location.assign('/__test_result/' + encodeURIComponent(msg));",
        "(" +
          exercise.toString() +
          ")(" +
          JSON.stringify(input) +
          ").then(report, e => report('failed: ' + e.message));",
        "}",
      ].join("\n"),
    );
    await execute(
      "cargo",
      ["build", "--locked", "--offline", "--bin", "mergeyard-window-test"],
      {
        cwd: source,
        env: { ...process.env, CARGO_TARGET_DIR: target },
        timeout: 300000,
      },
    );
    const window = join(target, "debug/mergeyard-window-test");
    await execute("/usr/bin/codesign", [
      "--force",
      "--options",
      "runtime",
      "--sign",
      "-",
      window,
    ]);
    await execute("/usr/bin/codesign", ["--verify", "--strict", window]);
    // The test server already runs in a private home with local fixtures.
    // The shell pairs over its own control socket just as on re-open.
    const support = join(home, "Library/Application Support");
    await mkdir(support, { recursive: true });
    await symlink(api.options.env.MERGEYARD_HOME, join(support, "MergeYard"));
    for (let visit = 0; visit < openings; visit++) {
      const { stdout, stderr } = await execute(window, [], {
        cwd: home,
        timeout: 75000,
        env: {
          HOME: home,
          CFFIXED_USER_HOME: home,
          TEMP: home,
          TMPDIR: home,
          PATH: "/usr/bin:/bin",
        },
      });
      const result = /^result=(.+)$/m.exec(stdout);
      assert.ok(
        result,
        "Missing result from the Mac window. " + stderr.slice(-750),
      );
      assert.equal(decodeURIComponent(result[1]), "verified");
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
