import { server } from "./fixture.mjs";
import test from "node:test";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { execFileSync } from "node:child_process";
import { resolve, join } from "node:path";
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
test("P07 — real VM, mock GitHub tarball, restore, build and test", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mergeyard-test-"));
  t.after(() => rmSync(dir, { recursive: true }));
  mkdirSync(join(dir, "repo"));
  writeFileSync(
    join(dir, "repo", "Sample.csproj"),
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup><ItemGroup><PackageReference Include="Fixture.Lib" Version="1.0.0"/><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.14.1"/><PackageReference Include="xunit" Version="2.9.3"/><PackageReference Include="xunit.runner.visualstudio" Version="3.1.1"/></ItemGroup></Project>',
  );
  writeFileSync(
    join(dir, "repo", "Test.cs"),
    'public class Test { [Xunit.Fact] public void PrivateGuest(){Xunit.Assert.Null(System.Environment.GetEnvironmentVariable("MERGEYARD_GITHUB_TOKEN")); Xunit.Assert.NotEqual("root",System.Environment.UserName);}}',
  );
  writeFileSync(
    join(dir, "repo", "nuget.config"),
    '<configuration><packageSources><clear/><add key="Private" value="https://invalid.example/v3/index.json"/><add key="Public" value="https://api.nuget.org/v3/index.json"/></packageSources><packageSourceMapping><packageSource key="Private"><package pattern="Fixture.*"/></packageSource><packageSource key="Public"><package pattern="*"/></packageSource></packageSourceMapping></configuration>',
  );
  writeFileSync(
    join(dir, "Fixture.Lib.nuspec"),
    "<package><metadata><id>Fixture.Lib</id><version>1.0.0</version><authors>Test</authors><description>Fixture package</description></metadata></package>",
  );
  const pkg = execFileSync("zip", ["-q", "-", "Fixture.Lib.nuspec"], {
    cwd: dir,
  });
  let packages = 0;
  const sample = process.env.MERGEYARD_SAMPLE_REPO;
  const sha = sample
    ? execFileSync("git", ["-C", sample, "rev-parse", "HEAD"]).toString().trim()
    : "a".repeat(40);
  const tar = sample
    ? execFileSync(
        "git",
        [
          "-C",
          sample,
          "archive",
          "--format=tar.gz",
          "--prefix=repo/",
          sha,
          "Directory.Build.props",
          "Directory.Packages.props",
          "global.json",
          "nuget.config",
          "libraries",
          "apis/src",
          "aspire/src",
        ],
        { maxBuffer: 128 * 1024 * 1024 },
      )
    : execFileSync("/usr/bin/tar", ["-czf", "-", "-C", dir, "repo"]);
  const mock = createServer(async (req, res) => {
    if (req.url.startsWith("/feed/")) {
      if (
        req.headers.authorization !==
        "Basic " + Buffer.from("mergeyard:private-fixture").toString("base64")
      ) {
        res.writeHead(401);
        return res.end();
      }
      if (sample) {
        const { readdirSync, readFileSync } = await import("node:fs");
        const match = req.url.match(
          /^\/feed\/([a-z0-9._-]+)\/(index\.json|([a-z0-9._-]+)\/([a-z0-9._-]+\.nupkg))$/,
        );
        if (!match || match.slice(1).some((v) => v?.startsWith("."))) {
          res.writeHead(404);
          return res.end();
        }
        const path = join(process.env.HOME, ".nuget", "packages", match[1]);
        try {
          if (match[2] === "index.json")
            return res.end(JSON.stringify({ versions: readdirSync(path) }));
          packages++;
          return res.end(readFileSync(join(path, match[3], match[4])));
        } catch {
          res.writeHead(404);
          return res.end();
        }
      }
      if (req.url.endsWith("index.json"))
        return res.end(JSON.stringify({ versions: ["1.0.0"] }));
      packages++;
      return res.end(pkg);
    }
    if (req.url.includes("tarball")) return res.end(tar);
    return res.end(
      JSON.stringify({
        head: { sha, repo: { full_name: "org/repo" } },
      }),
    );
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  t.after(() => mock.close());
  const api = await server(t, {
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
    MERGEYARD_NUGET_REPO: "org/repo",
    MERGEYARD_NUGET_PREFIXES: sample
      ? "Apcoa.,ValueSpaces.,Nucleus.,EvMng."
      : "fixture.",
    MERGEYARD_TEST_REPO: "org/repo",
    MERGEYARD_TEST_PROJECT: sample
      ? "libraries/test/Nucleus.Libraries.ApiKey.Tests/Nucleus.Libraries.ApiKey.Tests.csproj"
      : "",
    MERGEYARD_NUGET_TOKEN: "private-fixture",
    MERGEYARD_NUGET_FLAT_URL:
      "http://127.0.0.1:" + mock.address().port + "/feed/",
    MERGEYARD_GITHUB_TOKEN: "test",
    MERGEYARD_TEST_LIMA_HOME: resolve("target/lima"),
  });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  execFileSync("sqlite3", [
    api.options.env.MERGEYARD_HOME + "/mergeyard.db",
    "INSERT INTO projects(repo) VALUES('org/repo'); INSERT INTO runners VALUES('org/repo','probe','Stopped');",
  ]);
  const run = async (setup) => {
    const response = await api.post(
      "/api/v1/commands",
      {
        key: crypto.randomUUID(),
        repo: "org/repo",
        number: setup ? 0 : 1,
        setup,
        approve: true,
      },
      cookie,
    );
    assert.equal(response.status, 200);
    const id = (await response.json()).id;
    for (let i = 0; i < 600; i++) {
      await delay(500);
      const s = await (
        await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
      ).json();
      const row = s.runs.find((r) => r.id === id);
      if (row.state === "Blocked") assert.fail(row.result.slice(-1600));
      if (row.state === "Done") {
        if (!setup)
          console.log(
            "Guest test",
            sha,
            "package downloads",
            packages,
            row.result
              .split("\n")
              .filter((l) => l.includes("Passed:"))
              .join(" "),
          );
        assert.match(row.result, setup ? /10\.0\.302/ : /Passed: +[1-9]/);
        return;
      }
    }
    assert.fail("timeout");
  };
  await run(true);
  await run(false);
  if (!sample) assert(packages > 0);
});
