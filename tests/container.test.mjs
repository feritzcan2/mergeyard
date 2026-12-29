// Jobs in real containers. Everything but GitHub and the model is real: the
// server, `mergeyard connect`, Docker, and MergeYard inside of the container.
// Without Docker, or without MergeYard for Linux, there is nothing to test.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { agents, claude } from "./agent-fixture.mjs";
import { borrowedProgram, subscriptionProgram } from "./import-fixture.mjs";
import { PATH, schedule, SECRET, start } from "./address-fixture.mjs";

const run = (...args) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const lines = (text) => text.split("\n").filter(Boolean);
const REMOTE = "https://github.com/org/repo.git";

/** Why these tests cannot run here, or nothing. */
function missing() {
  let arch;
  try {
    arch = run("info", "--format", "{{.Architecture}}");
  } catch {
    return "Docker is not running";
  }
  if (process.platform === "linux") {
    // The program is built for this system, and the test's image is Debian 12.
    const libc = execFileSync("ldd", ["--version"], { encoding: "utf8" });
    const minor = Number(libc.match(/ 2\.(\d+)$/m)?.[1]);
    return minor > 36 && !program
      ? "This system is newer than the image. Set MERGEYARD_LINUX_PROGRAM"
      : undefined;
  }
  const target = arch.replace("arm64", "aarch64").replace("amd64", "x86_64");
  program ??= resolve(
    process.env.CARGO_TARGET_DIR || "target",
    `${target}-unknown-linux-gnu/debug/mergeyard`,
  );
  if (!existsSync(program))
    return `MergeYard for Linux is not built. Run: bash packaging/linux.sh ${target} debug`;
  const built = statSync(program).mtimeMs;
  for (const file of readdirSync("src/computers", { recursive: true }))
    assert(
      statSync(join("src/computers", file)).mtimeMs < built,
      `MergeYard for Linux is older than ${file}. Run: bash packaging/linux.sh ${target} debug`,
    );
}
let program = process.env.MERGEYARD_LINUX_PROGRAM;
const skip = missing();
const docker = skip
  ? ""
  : execFileSync("sh", ["-c", "command -v docker"], { encoding: "utf8" });
const options = { skip, timeout: 280000 };

/** A computer that runs jobs in containers, and without `only` also in folders. */
async function containers(
  t,
  {
    only = true,
    limits = [],
    wrap,
    imports = false,
    borrow = false,
    ...more
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "mergeyard-image-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const host = run(
    "context",
    "inspect",
    "--format",
    "{{.Endpoints.docker.Host}}",
  );
  const api = await agents(t, {
    ...more,
    computer: {
      options: [...(only ? ["--only-containers"] : []), ...limits],
      env: (bin) => ({
        ...(wrap?.(bin) && {}),
        ...(borrow &&
          (() => {
            for (const id of ["claude", "codex"]) {
              writeFileSync(join(bin, id), borrowedProgram(id, true));
              chmodSync(join(bin, id), 0o755);
            }
            return {};
          })()),
        PATH:
          (only && !borrow ? "" : bin + ":") +
          docker.trim().replace(/\/docker$/, "") +
          ":/usr/bin:/bin",
        DOCKER_HOST: process.env.DOCKER_HOST ?? host,
        DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? join(homedir(), ".docker"),
        ...(program && { MERGEYARD_LINUX_PROGRAM: program }),
      }),
      ready: (c) =>
        c.ways && !JSON.parse(c.ways).find((w) => w.id === "container").problem,
    },
  });
  // Docker Desktop reaches a server of this test by itself.
  if (process.platform === "linux") {
    const port = Number(new URL(api.app.url).port);
    const format = "{{(index .IPAM.Config 0).Gateway}}";
    const gateway = run("network", "inspect", "bridge", "--format", format);
    const relay = createServer((near) => {
      const far = connect(port, "127.0.0.1");
      near.pipe(far).pipe(near);
      for (const end of [near, far]) end.on("error", () => near.destroy());
    });
    await new Promise((done) => relay.listen(port, gateway, done));
    t.after(() => relay.close());
  }
  const path = join(api.home, ".mergeyard/connection.json");
  const owner = createHash("sha256").update(path).digest("hex").slice(0, 8);
  const filter = ["--filter", "label=mergeyard.owner=" + owner];
  const mine = {
    containers: () => lines(run("ps", "-aq", ...filter)),
    volumes: () => lines(run("volume", "ls", "-q", ...filter)),
    images: () => lines(run("image", "ls", "-q", ...filter)),
  };
  // The image of the project. It brings stand-ins for the agents, so the
  // recipe does not install the real ones. It is the same in every test, so
  // Docker builds most of it only once.
  const image = "mergeyard-test:" + owner;
  writeFileSync(
    join(dir, "claude"),
    borrow
      ? borrowedProgram("claude")
      : imports
        ? subscriptionProgram("claude")
        : claude("/usr/local/bin/node"),
  );
  writeFileSync(
    join(dir, "codex"),
    borrow
      ? borrowedProgram("codex")
      : imports
        ? subscriptionProgram("codex")
        : "#!/bin/sh\nexit 1\n",
  );
  for (const name of ["claude", "codex"]) chmodSync(join(dir, name), 0o755);
  writeFileSync(
    join(dir, "Dockerfile"),
    "FROM node:22-bookworm-slim\nCOPY claude codex /usr/local/bin/\nENV PROJECT_TOOL=ready\n",
  );
  run("build", "-q", "-t", image, dir);
  t.after(async () => {
    // The computer has stopped by now, and its containers with it.
    for (let i = 0; mine.containers().length && i < 100; i++) await delay(100);
    const left = mine.containers();
    if (left.length) run("rm", "-f", "-v", ...left);
    const volumes = mine.volumes();
    if (volumes.length) run("volume", "rm", "-f", ...volumes);
    const images = [...new Set(mine.images())];
    if (images.length) run("image", "rm", "-f", ...images);
    run("image", "rm", "-f", image);
    assert.deepEqual(left, []);
  });
  const project = async () =>
    (await api.get("snapshot")).projects.find((p) => p.repo === "org/repo");
  /** Chooses the way and returns the result of the test that follows. */
  const choose = async (settings, way = "container") => {
    await api.json("projects/way", {
      repo: "org/repo",
      choice: { way, settings },
    });
    return tested();
  };
  const tested = () =>
    api.wait(
      "test of the way",
      async () => {
        const tried = JSON.parse((await project()).tried ?? "{}");
        return tried.state && tried.state !== "running" && tried;
      },
      240,
    );
  return Object.assign(api, { owner, mine, image, project, choose, tested });
}
async function workflow(api, steps, provider = "claude") {
  await api.json("agents", {
    version: 0,
    name: "Developer",
    agent: { provider, model: "default", expertise: "Engineer" },
  });
  const actor = (await api.get("snapshot")).agents[0].id;
  // Steps can be tried alone or run in this order as a workflow.
  steps = steps.map((step, i) => ({
    ...step,
    ...(step.type === "write" && { actor }),
    yes: steps[i + 1]?.id,
  }));
  const flow = { entry: steps[0].id, steps };
  await api.json("workflows", {
    repo: "org/repo",
    version: 0,
    flow,
  });
  return flow;
}
const trial = (api, step, number = 7) =>
  api.json(
    "step-trials",
    {
      key: crypto.randomUUID(),
      repo: "org/repo",
      number,
      version: 1,
      step,
      approve: true,
    },
    200,
  );
const passed = (run) =>
  assert(["Done", "Trial ready"].includes(run.state), run.result);
const command = (id, instructions) => ({
  id,
  name: id,
  type: "command",
  instructions,
});

const watch = async (api) => {
  await api.json("policy", { repo: "org/repo", watch: true });
  await api.wait("first scan", () =>
    Number(api.db("select seeded from policies where repo='org/repo'")),
  );
};

test("an agent works in its own container", options, async (t) => {
  const age = `sed -i 's/"fetched":[0-9]*/"fetched":1/' ../github.json`;
  const seen = [];
  const api = await containers(t, {
    agent: (turn) => {
      if (turn.out === undefined)
        return {
          run: `whoami; echo "$PROJECT_TOOL $FEED"; pwd
ls /Users /Volumes 2>/dev/null | wc -l
echo "$GH_TOKEN"; ${age}`,
        };
      seen.push(turn.out.trim());
      if (seen.length === 1) {
        // GitHub no longer accepts what the job started with. The next one
        // comes from the server, which the container cannot reach itself.
        api.app.tokens.delete(seen[0].split("\n").at(-1));
        return {
          run: `echo "$GH_TOKEN"; echo 12 > price.txt; git commit -qam Fix
git push -q ${REMOTE} HEAD:refs/heads/fixed 2>&1`,
        };
      }
      return { say: "Done with " + seen[0] };
    },
  });
  // Too short to be handed out twice.
  api.app.minutes = 35;
  const secret = { repo: "org/repo", name: "FEED", value: "feed-password" };
  await api.json("projects/value", secret);
  const tried = await api.choose({ image: api.image, memory: "2", cpus: "2" });
  assert.equal(tried.state, "passed", tried.detail);
  assert.match(tried.detail, /^git version/);
  const titles = (rows) => rows.map((s) => s.title);
  const steps = await api.get("projects/way/steps?repo=org%2Frepo");
  const names = titles(steps);
  for (const title of [
    "Looking for the image",
    "Building the image, step 12 of 12",
    "Starting the container",
    "Looking at the tools",
  ])
    assert(names.includes(title), title + " is not in " + names);
  assert.equal(new Set(names).size, names.length);
  assert(steps.every((s) => s.ok));
  assert.match(steps.find((s) => /step 12 of 12/.test(s.title)).body, /RUN/);
  assert.deepEqual(tried.agents, [
    { id: "claude", signedOut: false, signedIn: true },
  ]);
  assert.deepEqual((await api.project()).vars, '["FEED"]');
  await workflow(api, [
    { id: "fix", name: "Fix", type: "write", instructions: "Fix it" },
  ]);
  await watch(api);
  api.github.open("feature");
  const fixed = await api.ended(1);
  const [user, values, folder, files, first] = seen[0].split("\n");
  assert.deepEqual(
    [user, values, files.trim()],
    ["mergeyard", "ready feed-password", "0"],
  );
  assert.match(folder, /^\/home\/mergeyard\/\.mergeyard\/work\/.*\/source$/);
  assert.notEqual(seen[1].split("\n")[0], first);
  assert.equal(api.git("show", "fixed:price.txt"), "12", seen[1]);
  const kept = api.db("select title,body from agent_activity");
  assert.match(kept, /ready \[redacted\]/);
  assert.match(kept, /^Starting the container\|\nGetting the code\|$/m);
  assert.doesNotMatch(kept + JSON.stringify(fixed), /feed-password|ghs_/);
});

test(
  "a conversation keeps its container for the next message",
  options,
  async (t) => {
    const api = await containers(t, {
      agent: (turn) =>
        turn.out === undefined
          ? { run: "cat ../left 2>/dev/null; hostname | tee -a ../left" }
          : { say: turn.out.trim() },
    });
    const tried = await api.choose({ image: api.image });
    assert.equal(tried.state, "passed", tried.detail);
    const say = (message, thread) =>
      api.json("projects/org/repo/assistant", { message, thread }, 200);
    const first = await say("First");
    assert.match(first.reply, /^\w+$/);
    assert.equal(api.mine.containers().length, 1);
    const began = Date.now();
    const second = await say("Second", first.thread);
    t.diagnostic("The second answer took " + (Date.now() - began) + " ms");
    assert.equal(second.reply, first.reply + "\n" + first.reply);

    // The next message does without it where somebody removed it.
    run("rm", "-f", "-v", ...api.mine.containers());
    const third = await say("Third", first.thread);
    assert.match(third.reply, /^\w+$/);
    // Other settings of the project need another container.
    const secret = { repo: "org/repo", name: "FEED", value: "feed-password" };
    await api.json("projects/value", secret);
    const fourth = await say("Fourth", first.thread);
    assert.match(fourth.reply, /^\w+$/);
    await api.json(
      "projects/org/repo/assistant/stop",
      { thread: first.thread },
      200,
    );
    await api.wait(
      "the end of the container",
      () => !api.mine.containers().length,
    );
  },
);

test(
  "a repository on another Git server keeps its sign-in out of a container where that is turned off",
  options,
  async (t) => {
    const host = run(
      "context",
      "inspect",
      "--format",
      "{{.Endpoints.docker.Host}}",
    );
    const image = "mergeyard-test:address-" + process.pid;
    const dir = mkdtempSync(join(tmpdir(), "mergeyard-image-"));
    t.after(() => rmSync(dir, { recursive: true }));
    writeFileSync(join(dir, "claude"), claude("/usr/local/bin/node"));
    writeFileSync(join(dir, "codex"), "#!/bin/sh\nexit 1\n");
    for (const name of ["claude", "codex"]) chmodSync(join(dir, name), 0o755);
    writeFileSync(
      join(dir, "Dockerfile"),
      "FROM node:22-bookworm-slim\nCOPY claude codex /usr/local/bin/\n",
    );
    run("build", "-q", "-t", image, dir);
    const seen = [];
    const s = await start(
      t,
      ({ system, prompt, out }) => {
        if (out !== undefined) seen.push(out);
        if (out !== undefined || /looked at the repository/.test(prompt))
          return { say: "Tried it." };
        const branch = /HEAD:refs\/heads\/(\S+)/.exec(system)?.[1];
        return {
          run: `whoami; echo 2 > price.txt; git commit -qam Work
grep -rl ${SECRET} /home/mergeyard 2>/dev/null
printf 'url=%s\\n\\n' "$(git remote get-url origin)" | git credential fill 2>/dev/null
git push -q origin HEAD:refs/heads/${branch}; echo code $?`,
        };
      },
      {
        path: docker
          .trim()
          .replace(/docker$/, ":")
          .replace("/:", ":"),
        env: {
          DOCKER_HOST: process.env.DOCKER_HOST ?? host,
          DOCKER_CONFIG:
            process.env.DOCKER_CONFIG ?? join(homedir(), ".docker"),
          ...(program && { MERGEYARD_LINUX_PROGRAM: program }),
        },
      },
    );
    // The person is signed in to that server on this computer.
    writeFileSync(
      join(s.api.options.env.HOME, ".gitconfig"),
      `[credential]\n\thelper =\n\thelper = "!echo username=ana; echo password=${SECRET}; :"\n[user]\n\tname = Ana\n\temail = ana@example.org\n`,
    );
    const { repo } = await s.post(
      "projects/address",
      { name: "App", address: s.base + PATH, computer: "local", lend: false },
      200,
    );
    const owner = createHash("sha256")
      .update(s.api.options.env.MERGEYARD_HOME)
      .digest("hex")
      .slice(0, 8);
    t.after(() => {
      const mine = ["--filter", "label=mergeyard.owner=" + owner];
      const left = lines(run("ps", "-aq", ...mine));
      if (left.length) run("rm", "-f", "-v", ...left);
      const volumes = lines(run("volume", "ls", "-q", ...mine));
      if (volumes.length) run("volume", "rm", "-f", ...volumes);
      const images = [...new Set(lines(run("image", "ls", "-q", ...mine)))];
      if (images.length) run("image", "rm", "-f", ...images);
      run("image", "rm", "-f", image);
    });
    await s.post("projects/way", {
      repo,
      choice: { way: "container", settings: { image } },
    });
    for (let i = 0; ; i++) {
      const { tried } = (await s.snapshot()).projects[0];
      const now = typeof tried === "string" ? JSON.parse(tried) : tried;
      if (now?.state === "passed") break;
      assert(now?.state !== "failed" && i < 900, JSON.stringify(now));
      await delay(200);
    }
    const step = { ...s.steps[0], yes: null };
    await s.post("workflows", {
      repo,
      version: 0,
      flow: { entry: "", merged: [], triggers: [schedule], steps: [step] },
    });
    await s.post("projects/first-results", { repo, always: true });
    const work = async (count) => {
      await s.post("schedules/daily/run", {
        repo,
        version: 1,
        key: crypto.randomUUID(),
      });
      return s.wait("work", ({ runs }) => {
        const ended = runs.filter((r) => ["Done", "Blocked"].includes(r.state));
        return ended.length === count && ended.sort((a, b) => b.id - a.id)[0];
      });
    };
    const refused = await work(1);
    assert.equal(refused.answer, 0, refused.result);
    assert.match(seen[0], /^mergeyard\n/);
    assert.doesNotMatch(seen[0], /code 0|\/login/);

    await s.post("projects/source", { repo, lend: true });
    const pushed = await work(2);
    assert.equal(pushed.answer, 1, pushed.result + seen.join("\n--\n"));
    assert.equal(s.inRemote("show", pushed.branch + ":price.txt"), "2");
    assert.equal(
      s.inRemote("log", "-1", "--format=%an %ae", pushed.branch),
      "Ana ana@example.org",
    );
    assert.equal(s.inRemote("show", "main:price.txt"), "1");
    // The agent printed it. No other job of the project can read it, and what
    // the server keeps does not contain it.
    const second = seen.find((out) => /code 0/.test(out));
    assert.match(second, new RegExp("password=" + SECRET));
    assert.doesNotMatch(second, /\/login/);
    const kept = s.sql(".dump");
    assert.match(kept, /password=\[redacted\]/);
    assert.doesNotMatch(kept, new RegExp(SECRET));
  },
);

test("a job has a Docker of its own", options, async (t) => {
  const api = await containers(t, { limits: ["--allow-docker"] });
  // Nobody has to turn it on.
  const tried = await api.choose({ image: api.image });
  assert.equal(tried.state, "passed", tried.detail);
  await workflow(api, [
    command(
      "docker",
      `docker version --format '{{.Server.Os}}'
echo hello > index.html
docker run -d -p 8080:80 -v "$PWD:/www" busybox httpd -f -h /www >/dev/null
docker run --name short busybox echo short-lived log >/dev/null; docker rm short >/dev/null
docker run -d --name talks busybox sh -c 'echo ready to serve; sleep 60' >/dev/null
for i in $(seq 50); do curl -fs localhost:8080 && break; sleep 0.1; done
docker images -q | wc -l; docker ps -aq | wc -l; sleep 6`,
    ),
    command("slow", "echo started > ~/slow; sleep 300"),
    command(
      "after",
      `cat ~/slow; docker images -q | wc -l; docker ps -aq | wc -l
sleep 2; ls ~/.mergeyard/work | grep -c running`,
    ),
  ]);
  api.github.open("feature");
  // Two at the same time open the same port, each in its own Docker.
  await trial(api, "docker");
  await trial(api, "docker");
  await api.wait("two containers", () => api.mine.containers().length === 2);
  for (const id of [1, 2]) {
    const run = await api.ended(id);
    passed(run);
    assert.match(run.result, /^linux\n(.*\n)*hello\n\s*1\n\s*2\n/);
    const look = await api.get(`runs/${id}/look`);
    const facts = Object.fromEntries(look.facts.map((f) => [f.name, f.value]));
    assert.match(facts.CPU, /%$/);
    assert.match(facts["Most memory seen"], /^[\d.]+ [MG]B of [\d.]+ [MG]B$/);
    assert.equal(facts.Image, api.image);
    const talks = look.parts.find((p) => p.name === "talks");
    assert.equal(talks.log, "ready to serve");
    assert.match(talks.state, /^Up /);
    assert.equal(talks.about, "busybox");
  }

  // A cancelled job leaves nothing, and the next one goes on with the images.
  const started = () => {
    try {
      const [id] = api.mine.containers();
      return id && run("exec", id, "cat", "/home/mergeyard/slow");
    } catch {
      return false;
    }
  };
  await trial(api, "slow");
  await api.wait("slow job", started);
  await api.json("runs/3/cancel");
  await api.wait("no container", () => !api.mine.containers().length);
  await trial(api, "after");
  const after = await api.ended(4);
  assert.match(after.result, /^started\n\s*1\n\s*0\n\s*1\n/, after.result);

  // Nobody can remove this container any more. It ends by itself.
  await trial(api, "slow");
  await api.wait("slow job", started);
  const back = await api.crash();
  await api.wait("no container", () => !api.mine.containers().length);
  back();
  await api.wait(
    "connection",
    async () => (await api.get("snapshot")).server.online.length,
  );
  const files = () => api.mine.volumes().filter((v) => /-docker-/.test(v));
  assert.equal(files().length, 2);

  // A month later these files go, unless the project keeps them.
  const notes = join(api.dir, "mergeyard", `containers-${api.owner}.json`);
  const later = async () => {
    await api.wait("no container", () => !api.mine.containers().length);
    const start = await api.crash();
    const all = JSON.parse(readFileSync(notes, "utf8"));
    for (const name in all.used) all.used[name] -= 31 * 24 * 3600;
    writeFileSync(notes, JSON.stringify({ ...all, looked: 0 }));
    start();
    await api.wait(
      "cleaning up",
      () => JSON.parse(readFileSync(notes, "utf8")).looked,
    );
    await api.wait(
      "connection",
      async () => (await api.get("snapshot")).server.online.length,
    );
  };
  const settings = { image: api.image, docker: "on" };
  const off = await api.choose({ ...settings, "clean-up": "off" });
  assert.equal(off.state, "passed", off.detail);
  await later();
  await delay(2000);
  assert.equal(files().length, 2);
  assert.equal(api.mine.images().length, 1);
  assert.equal((await api.choose(settings)).state, "passed");
  await later();
  await api.wait("no files of Docker", () => !files().length);
  await api.wait("no image", () => !api.mine.images().length);
  assert(api.mine.volumes().some((v) => v.endsWith("-home")));
  assert(api.mine.volumes().some((v) => v.endsWith("-sign-in")));
  // The next job makes everything anew.
  assert.equal((await api.choose(settings)).state, "passed");
});

test(
  "the owner of a computer decides what a container may do",
  options,
  async (t) => {
    const api = await containers(t);
    const [computer] = (await api.get("snapshot")).computers;
    const [way, ...others] = JSON.parse(computer.ways);
    assert.deepEqual([way.id, others], ["container", []]);
    const sysbox = /sysbox/.test(run("info", "--format", "{{json .Runtimes}}"));
    assert.equal(
      way.fields.some((f) => f.id === "docker"),
      sysbox,
    );
    if (!sysbox) {
      const refused = await api.choose({ image: api.image, docker: "on" });
      assert.equal(refused.state, "failed");
      assert.match(refused.detail, /does not allow Docker inside/);
    }
    const folder = await api.choose({}, "folder");
    assert.match(folder.detail, /only in containers/);
    const alpine = await api.choose({ image: "alpine:latest" });
    assert.match(alpine.detail, /based on Debian or Ubuntu\.$/);
    const none = await api.choose({ image: "mergeyard-test:nowhere" });
    assert.match(
      none.detail,
      /Cannot build the image from mergeyard-test:nowhere\./,
    );
    const packages = await api.choose({
      image: api.image,
      packages: "no-such-package tree",
    });
    assert.match(
      packages.detail,
      /The extra packages cannot be installed\. Unable to locate package no-such-package/,
    );
    const script = await api.choose({
      image: api.image,
      setup: "echo first\nfalse\necho never",
    });
    assert.match(script.detail, /The setup script ended with status 1\./);
    const wrong = await api.choose({ memory: "a lot" });
    assert.match(wrong.detail, /Enter the memory in GB as a number/);

    // The job cannot use another way either.
    await api.choose({}, "folder");
    await workflow(api, [
      command(
        "check",
        "pwd; tree --version; made-here; docker ps 2>&1 && exit 1; test -w /var/run/docker.sock || exit 10",
      ),
    ]);
    api.github.open("feature");
    await trial(api, "check");
    await api.wait("a reason", (runs) =>
      /cannot run jobs in the way/.test(runs[0]?.result),
    );
    await api.choose({
      image: api.image,
      packages: "tree",
      // With Sysbox it would be on.
      docker: "off",
      setup: `printf '#!/bin/sh\\necho "made by $0"\\n' > /usr/local/bin/made-here
chmod +x /usr/local/bin/made-here`,
    });
    const run1 = await api.ended(1);
    assert.match(run1.result, /tree v\d/);
    assert.match(run1.result, /made by \/usr\/local\/bin\/made-here/);
    assert.match(run1.result, /Command decision: no$/);
    assert.match(run1.result, /\/home\/mergeyard\//);
    await api.wait("no container", () => !api.mine.containers().length);
  },
);

test("Assistant repairs a job inside its container", options, async (t) => {
  const repairs = [];
  const api = await containers(t, {
    agent: (turn) => {
      if (turn.out === undefined) {
        repairs.push(JSON.parse(turn.prompt.slice(turn.prompt.indexOf("{"))));
        return {
          run: `mkdir -p ~/new && printf '#!/bin/sh\\necho it works\\n' > ~/new/tool && chmod +x ~/new/tool
sudo mv ~/new/tool /usr/bin/tool; tool`,
        };
      }
      const solved = turn.out.trim() === "it works";
      return { say: JSON.stringify({ solved, report: "Installed tool." }) };
    },
  });
  const tried = await api.choose({ image: api.image });
  assert.equal(tried.state, "passed", tried.detail);
  await workflow(api, [command("check", "tool")]);
  api.github.open("feature");
  // The next job gets a fresh container, so it lacks the same again.
  for (const id of [1, 2]) {
    await trial(api, "check");
    const run = await api.ended(id);
    passed(run);
    assert.match(run.result, /^it works\n/);
    assert.equal(run.repair, "Installed tool.");
  }
  const [first, second] = repairs;
  assert.equal(first.runsIn.now.way, "container");
  assert.match(first.runsIn.about, /container/);
  assert.deepEqual(first.earlierRepairs, []);
  assert.equal(second.earlierRepairs.length, 1);
});

test(
  "a repair suggests settings, and one approval tests and uses them",
  options,
  async (t) => {
    const turns = [];
    const suggest = (solved, settings) => ({
      say: JSON.stringify({
        solved,
        report: "The environment lacks something.",
        ask: { question: "May I change this?", settings: { settings } },
      }),
    });
    const api = await containers(t, {
      agent: (turn) => {
        turns.push(turn.prompt);
        if (turn.prompt.includes("not possible"))
          return suggest(false, { memory: "1" });
        // The computer does not know this setting.
        if (turn.prompt.includes('"name":"limit"'))
          return suggest(false, { size: "1" });
        if (turn.out === undefined) return { run: "sudo touch /usr/bin/ready" };
        return suggest(true, { cpus: "1" });
      },
    });
    const tried = await api.choose({ image: api.image });
    assert.equal(tried.state, "passed", tried.detail);
    await workflow(api, [
      command("limit", "grep -vq max /sys/fs/cgroup/memory.max || exit 5"),
      command("ready", "test -e /usr/bin/ready || exit 5"),
    ]);
    api.github.open("feature");
    const settings = async () =>
      JSON.parse((await api.get("snapshot")).projects[0].choice).settings;
    const provide = (id, body, status = 200) =>
      api.json("runs/" + id + "/provide", body, status);

    await trial(api, "limit");
    const stopped = await api.ended(1);
    assert.equal(stopped.state, "Blocked", stopped.result);
    assert.match(turns[1], /has no setting size/);
    assert.deepEqual(stopped.ask.changes, [
      { name: "Memory in GB", before: "Not set", after: "1", about: null },
    ]);
    // Nothing changes before the approval.
    assert.equal((await settings()).memory, undefined);
    await provide(1, {});
    const again = await api.ended(2);
    passed(again);
    assert.equal((await settings()).memory, "1");
    await provide(1, {}, 409);

    // A repaired step goes on, and the suggestion is for the next ones.
    await trial(api, "ready");
    const done = await api.ended(3);
    passed(done);
    assert.equal(done.ask.solved, 1);
    assert.equal(done.ask.changes[0].name, "CPUs");
    await provide(3, { decline: true });
    assert.equal((await settings()).cpus, undefined);
    assert.match(
      api.db("select answer from repair_asks where run=3"),
      /^No, keep/,
    );
  },
);

test(
  "Assistant works outside only for an approved plan",
  options,
  async (t) => {
    let fixed = false;
    let hold = false;
    const outside = [];
    const seen = [];
    const plan = "Create the file proof. Undo: remove it.";
    const api = await containers(t, {
      only: false,
      agent: (turn) => {
        if (turn.system.includes("approved that you work on it once")) {
          if (turn.out === undefined) {
            outside.push(turn.prompt);
            return {
              run: `${hold ? "sleep 60; " : ""}uname -s; ls; echo "feed=$FEED"; test -e /.dockerenv || echo outside`,
            };
          }
          seen.push(turn.out);
          fixed = true;
          return {
            say: JSON.stringify({ solved: true, report: "Made proof." }),
          };
        }
        if (turn.system.startsWith("You are Assistant")) {
          const ask = { question: "May I?", outside: plan };
          // Without permission of the project it has to do without.
          if (turn.prompt.includes("does not allow work outside"))
            delete ask.outside;
          else seen.push(turn.prompt.includes('"outsideAllowed":true'));
          return {
            say: JSON.stringify({
              solved: false,
              report: "Needs the computer.",
              ask,
            }),
          };
        }
        return {
          say: JSON.stringify(
            fixed
              ? { answer: true, report: "Fine" }
              : { technicalError: "The computer lacks proof." },
          ),
        };
      },
    });
    const tried = await api.choose({ image: api.image });
    assert.equal(tried.state, "passed", tried.detail);
    await api.json("projects/value", {
      repo: "org/repo",
      name: "FEED",
      value: "secret-feed",
    });
    await workflow(api, [
      { id: "look", name: "look", type: "write", instructions: "Look" },
    ]);
    api.github.open("feature");
    const provide = (id, body, status = 200) =>
      api.json("runs/" + id + "/provide", body, status);

    // Assistant does not ask where somebody turned it off.
    await api.json("projects/outside", { repo: "org/repo", allow: false });
    await trial(api, "look");
    const refused = await api.ended(1);
    assert.equal(refused.state, "Blocked", refused.result);
    assert.equal(refused.ask.outside, null);
    assert.deepEqual(seen.splice(0), [false]);
    await provide(1, { outside: true }, 409);

    await api.json("projects/outside", { repo: "org/repo", allow: true });
    await trial(api, "look");
    const asked = await api.ended(2);
    assert.equal(asked.ask.outside, plan);
    assert.match(asked.ask.place.about, /account of this computer/);
    assert.deepEqual(seen.splice(0), [true]);
    assert.equal(outside.length, 0);

    // Somebody stops it. The question stays, and says what became of it.
    hold = true;
    await provide(2, { outside: true });
    const run = async (id) =>
      (await api.get("snapshot")).runs.find((r) => r.id === id);
    await api.wait("the work outside", async () => (await run(2)).outside);
    assert.equal((await run(2)).ask, null);
    await api.wait("its command", () => outside.length);
    await provide(2, { outside: true }, 409);
    // No job starts there meanwhile.
    await trial(api, "look");
    await api.wait("a job that waits", async () =>
      /has finished its work/.test((await run(3)).result),
    );
    await api.json("runs/2/outside/stop", {});
    const stopped = await run(2);
    assert.match(stopped.ask.tried, /Somebody stopped it/);
    await api.json("runs/2/outside/stop", {}, 409);
    assert.equal((await api.ended(3)).state, "Blocked");
    seen.length = 0;

    // The approved work runs on the computer, without code and variables.
    hold = false;
    await provide(3, { outside: true });
    const done = await api.ended(4);
    passed(done);
    assert.equal(
      seen[0].trim(),
      `${process.platform === "darwin" ? "Darwin" : "Linux"}\nfeed=\noutside`,
    );
    assert.match(outside.at(-1), /Create the file proof/);
    assert.deepEqual(
      api.db("select state from outside_work order by id").split("\n"),
      ["stopped", "solved"],
    );
    assert.match(
      api.db("select answer from repair_asks where run=3"),
      /Made proof/,
    );
    // The project itself still runs in containers.
    const { choice } = (await api.get("snapshot")).projects[0];
    assert.equal(JSON.parse(choice).way, "container");
  },
);

test("Assistant starts Docker once somebody allows it", options, async (t) => {
  let bin;
  const api = await containers(t, {
    only: false,
    wrap: (dir) => (bin = dir),
    agent: (turn) => {
      if (!turn.system.includes("approved that you work on it once"))
        return { say: "?" };
      return turn.out === undefined
        ? { run: `rm '${bin}/down' && docker info 2>&1 >/dev/null && echo up` }
        : {
            say: JSON.stringify({
              solved: /^up$/m.test(turn.out),
              report: "It runs." + (/^up$/m.test(turn.out) ? "" : turn.out),
            }),
          };
    },
  });
  // This stands in for the real one. Nobody's Docker is stopped here.
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh\ntest -e '${bin}/down' && { echo 'Cannot connect to the Docker daemon' >&2; exit 1; }\nexec '${docker.trim()}' "$@"\n`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  const tried = await api.choose({ image: api.image });
  assert.equal(tried.state, "passed", tried.detail);
  writeFileSync(join(bin, "down"), "");
  const container = async () => {
    const { ways } = (await api.get("snapshot")).computers[0];
    return ways && JSON.parse(ways).find((w) => w.id === "container");
  };
  const down = await api.wait("the problem", async () => {
    const way = await container();
    return way?.problem && way;
  });
  assert.match(down.problem, /Docker is not running/);
  await api.json("projects/outside/start", {
    repo: "org/repo",
    plan: down.remedy,
  });
  const helped = await api.wait("the repair", async () => {
    const helped = JSON.parse((await api.project()).helped);
    return helped.state !== "running" && helped;
  });
  assert.deepEqual([helped.state, helped.report], ["solved", "It runs."]);
  assert.equal((await container()).problem, undefined);
  await api.json("projects/way/test", { repo: "org/repo" });
  assert.equal((await api.tested()).state, "passed");

  // Without Buildx the test names what Assistant could do about it.
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh\nif test "$1" = build; then echo 'ERROR: BuildKit is enabled but the buildx component is missing or broken.' >&2; exit 1; fi\nexec '${docker.trim()}' "$@"\n`,
  );
  const lacks = await api.choose({ image: "example.invalid/none:1" });
  assert.equal(lacks.state, "failed");
  assert.match(lacks.detail, /Docker there has no Buildx/);
  assert.match(lacks.remedy, /Assistant installs it/);
});

test(
  "build output stays only after completed jobs and is never shared concurrently",
  options,
  async (t) => {
    const api = await containers(t, {
      agent: () => ({
        say: JSON.stringify({
          solved: false,
          report: "Expected technical error.",
        }),
      }),
    });
    const tried = await api.choose({ image: api.image, keep: "on" });
    assert.equal(tried.state, "passed", tried.detail);
    api.commit("feature", { ".gitignore": "output\n" });
    api.github.open("feature");
    const flow = await workflow(api, [
      command("seed", "echo retained > output; pwd; exit 10"),
      command("read", "cat output || exit 1; pwd"),
      command("bad", "echo broken > output; exit 1"),
      command("fresh", "test ! -e output || exit 1; echo clean; pwd"),
      command(
        "hold",
        `echo retained > output
echo ready > ~/keep-started
while ! test -e ~/keep-release; do sleep 0.1; done
rm ~/keep-started ~/keep-release
pwd`,
      ),
      command(
        "chain-seed",
        `set -eu
sudo mkdir root-output
sudo sh -c 'printf retained > root-output/result; printf outside > /home/mergeyard/outside-owner'
sudo chmod 700 root-output
sudo chmod 600 root-output/result /home/mergeyard/outside-owner
sudo ln -s /home/mergeyard/outside-owner root-output/link
test "$(stat -c %u root-output)" = 0
pwd`,
      ),
      command(
        "chain-read",
        `set -eu
test "$(cat root-output/result)" = retained
printf updated > root-output/result
printf new > root-output/new
test "$(stat -c %u /home/mergeyard/outside-owner)" = 0
pwd
echo reused`,
      ),
    ]);
    const idle = () =>
      api.wait("no container", () => !api.mine.containers().length);
    await idle();
    await trial(api, "seed");
    const first = await api.ended(1);
    passed(first);
    assert.match(first.result, /Command decision: no/);
    const path = first.result.match(/^\/kept\/[^\n]+\/source$/m)?.[0];
    assert(path, first.result);
    await idle();

    await trial(api, "read");
    const second = await api.ended(2);
    passed(second);
    assert(second.result.startsWith(`retained\n${path}\n`), second.result);
    await idle();
    assert.equal(
      api.mine.volumes().filter((v) => v.includes("-source-")).length,
      1,
    );

    await trial(api, "bad");
    assert.equal((await api.ended(3)).state, "Blocked");
    await idle();
    await trial(api, "fresh");
    const fresh = await api.ended(4);
    passed(fresh);
    assert(fresh.result.startsWith(`clean\n${path}\n`), fresh.result);
    await idle();

    const hold = async () => {
      await trial(api, "hold");
      return api.wait("holding the kept source", () => {
        for (const id of api.mine.containers()) {
          try {
            if (
              run("exec", id, "cat", "/home/mergeyard/keep-started") === "ready"
            )
              return id;
          } catch {}
        }
      });
    };
    let holding = await hold();
    await trial(api, "fresh");
    const concurrent = await api.ended(6);
    passed(concurrent);
    assert.match(concurrent.result, /^clean\n\/home\/mergeyard\//);
    run("exec", holding, "touch", "/home/mergeyard/keep-release");
    passed(await api.ended(5));
    await idle();
    await trial(api, "read");
    passed(await api.ended(7));
    await idle();
    assert.equal(
      api.mine.volumes().filter((v) => v.includes("-source-")).length,
      1,
    );

    // With two folders, a second job at the same time gets one of its own.
    const two = { image: api.image, keep: "on", "keep-folders": "2" };
    assert.equal((await api.choose(two)).state, "passed");
    await idle();
    holding = await hold();
    await trial(api, "seed");
    const beside = await api.ended(9);
    passed(beside);
    const besidePath = beside.result.match(/^\/kept\/[^\n]+\/source$/m)?.[0];
    assert(besidePath && besidePath !== path, beside.result);
    run("exec", holding, "touch", "/home/mergeyard/keep-release");
    passed(await api.ended(8));
    await idle();
    assert.equal(
      api.mine.volumes().filter((v) => v.includes("-source-")).length,
      2,
    );

    assert.equal((await api.choose({ image: api.image })).state, "passed");
    await idle();
    await trial(api, "fresh");
    passed(await api.ended(10));
    await idle();
    assert.equal(
      api.mine.volumes().filter((v) => v.includes("-source-")).length,
      0,
    );

    // Let the workflow queue its own second step, without waiting for cleanup.
    assert.equal(
      (await api.choose({ image: api.image, keep: "on" })).state,
      "passed",
    );
    await idle();
    await api.json("workflows", {
      repo: "org/repo",
      version: 1,
      flow: { entry: "chain-seed", steps: flow.steps.slice(-2) },
    });
    // The first result of a step does not wait for a person here.
    await api.json("projects/first-results", {
      repo: "org/repo",
      always: true,
    });
    await watch(api);
    api.commit("next-feature", { ".gitignore": "root-output/\n" }, "main");
    api.github.open("next-feature");
    const seed = await api.ended(11);
    const read = await api.ended(12);
    passed(seed);
    passed(read);
    assert(seed.result.startsWith(`${path}\n`), seed.result);
    assert(read.result.startsWith(`${path}\nreused\n`), read.result);
    await idle();

    // A person deletes it. Another branch than the chosen ones keeps nothing.
    const clear = async () => {
      const body = { repo: "org/repo", field: "keep" };
      return (await api.json("projects/way/clear", body, 200)).text;
    };
    // The folder is free only a moment after its container is gone.
    await api.wait(
      "deleting the kept source",
      async () => (await clear()) === "Deleted 1 folder.",
    );
    assert.equal(await clear(), "There are no kept files.");
    const other = { image: api.image, keep: "on", "keep-branches": "other/*" };
    assert.equal((await api.choose(other)).state, "passed");
    await idle();
    api.commit("last-feature", { ".gitignore": "root-output/\n" }, "main");
    api.github.open("last-feature");
    passed(await api.ended(13));
    await api.ended(14);
    await idle();
    assert.equal(await clear(), "There are no kept files.");
  },
);

test(
  "subscription imports survive containers and are shared between projects without changing host logins",
  options,
  async (t) => {
    const api = await containers(t, {
      imports: true,
      agent: () => ({ say: "Done" }),
    });
    for (const [dir, file] of [
      [".claude", "mergeyard-token"],
      [".codex", "auth.json"],
    ]) {
      mkdirSync(join(api.home, dir), { recursive: true });
      writeFileSync(join(api.home, dir, file), "host-unchanged");
    }
    const settings = { image: api.image, docker: "off" };
    assert.equal((await api.choose(settings)).state, "passed");
    const [{ id: computer }] = (await api.get("snapshot")).computers;
    const put = async (agent, credential) => {
      const { id } = await api.json(
        "computers/sign-in",
        {
          computer,
          agent,
          credential,
          project: "org/repo",
        },
        200,
      );
      const done = await api.wait("import", async () => {
        const state = await api.get("computers/sign-in/" + id);
        return state.done && state;
      });
      assert.equal(done.problem, null);
      await api.tested();
      await api.wait("no container", () => !api.mine.containers().length);
    };
    await put("claude", "container-subscription");
    await put(
      "codex",
      JSON.stringify({
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: {
          id_token: "identity",
          access_token: "access",
          refresh_token: "original",
        },
        last_refresh: "2020-01-01T00:00:00Z",
      }),
    );
    const script = `set -eu
[ "$CLAUDE_CODE_OAUTH_TOKEN" = container-subscription ]
[ "$(stat -c '%u:%a' /sign-in/claude/mergeyard-token)" = '10001:600' ]
[ "$(stat -c '%u:%a' /sign-in/codex/auth.json)" = '10001:600' ]
node -e 'const a=require("/sign-in/codex/auth.json"); if(a.tokens.refresh_token !== "container-refreshed") process.exit(1)'
echo 'Both subscription sign-ins survived'
`;
    await workflow(api, [command("credentials", script)]);
    api.github.open("feature");
    await trial(api, "credentials");
    const first = await api.ended(1);
    passed(first);
    assert.match(first.result, /Both subscription sign-ins survived/);
    await api.wait("no container", () => !api.mine.containers().length);
    await trial(api, "credentials");
    passed(await api.ended(2));
    await api.wait("no container", () => !api.mine.containers().length);

    // A second project's trial has a different home volume, but the same login.
    execFileSync(api.binary, ["allow", "org/second"], {
      env: { HOME: api.home, PATH: "/usr/bin:/bin" },
    });
    await api.json("projects/setup", { name: "Second", repo: "org/second" });
    await api.json("projects/computer", { repo: "org/second", computer });
    await api.json("projects/way", {
      repo: "org/second",
      choice: { way: "container", settings },
    });
    const second = await api.wait("second project's agents", async () => {
      const project = (await api.get("snapshot")).projects.find(
        (p) => p.repo === "org/second",
      );
      const tried = JSON.parse(project.tried ?? "{}");
      return tried.state && tried.state !== "running" && tried;
    });
    assert.equal(second.state, "passed", second.detail);
    assert(second.agents.find((a) => a.id === "claude").signedIn);
    assert(second.agents.find((a) => a.id === "codex").signedIn);
    await api.wait("no container", () => !api.mine.containers().length);
    assert.equal(
      readFileSync(join(api.home, ".claude/mergeyard-token"), "utf8"),
      "host-unchanged",
    );
    assert.equal(
      readFileSync(join(api.home, ".codex/auth.json"), "utf8"),
      "host-unchanged",
    );
  },
);

test(
  "containers borrow the computer subscription without copying refresh tokens",
  options,
  async (t) => {
    const api = await containers(t, {
      borrow: true,
      agent: () => ({ say: "Done" }),
    });
    mkdirSync(join(api.home, ".claude"), { recursive: true });
    writeFileSync(
      join(api.home, ".claude/mergeyard-token"),
      "borrowed-claude-secret",
    );
    const settings = { image: api.image, docker: "off" };
    const tried = await api.choose(settings);
    assert.equal(tried.state, "passed", tried.detail);
    for (const id of ["claude", "codex"]) {
      const agent = tried.agents.find((a) => a.id === id);
      assert.equal(agent?.signedIn, true, JSON.stringify(tried));
      assert.equal(agent?.computerAccount, true, JSON.stringify(tried));
    }
    await workflow(
      api,
      [
        {
          id: "borrow",
          name: "Borrow",
          type: "write",
          instructions: "Use the computer account",
        },
      ],
      "codex",
    );
    api.github.open("feature");
    await trial(api, "borrow");
    const done = await api.ended(1);
    passed(done);
    assert.match(done.result, /Borrowed and refreshed/);
    assert.doesNotMatch(
      JSON.stringify(done) + api.db("select title,body from agent_activity"),
      /borrowed-secret|borrowed-claude-secret/,
    );
    assert.equal(readFileSync(join(api.home, "borrow-revision"), "utf8"), "1");
    await api.wait("no container", () => !api.mine.containers().length);
    assert.equal(
      readFileSync(join(api.home, ".claude/mergeyard-token"), "utf8"),
      "borrowed-claude-secret",
    );
    const conversation = await api.json(
      "projects/org/repo/assistant",
      { message: "Use the computer's Claude account" },
      200,
    );
    assert.match(conversation.reply, /Borrowed Claude/);
    assert.doesNotMatch(conversation.reply, /borrowed-claude-secret/);
    const signIn = api.mine.volumes().find((name) => name.endsWith("sign-in"));
    assert(signIn);
    assert.equal(
      run(
        "run",
        "--rm",
        "-v",
        signIn + ":/sign-in",
        "--entrypoint",
        "sh",
        api.image,
        "-c",
        "find /sign-in -name auth.json -o -name mergeyard-token -o -name .credentials.json",
      ),
      "",
    );
    run(
      "run",
      "--rm",
      "--user",
      "10001",
      "-v",
      signIn + ":/sign-in",
      "--entrypoint",
      "sh",
      api.image,
      "-c",
      "printf expired > /sign-in/claude/mergeyard-token; printf expired > /sign-in/codex/auth.json",
    );
    const explicit = await api.choose(settings);
    for (const id of ["claude", "codex"]) {
      const agent = explicit.agents.find((a) => a.id === id);
      assert.equal(agent?.signedOut, true, JSON.stringify(explicit));
      assert(!agent?.computerAccount, JSON.stringify(explicit));
    }
  },
);

test(
  "cancelling a container leaves the computer's native refresh running",
  options,
  async (t) => {
    const api = await containers(t, {
      borrow: true,
      agent: () => ({ say: "Done" }),
    });
    const tried = await api.choose({ image: api.image, docker: "off" });
    assert.equal(tried.state, "passed", tried.detail);
    writeFileSync(join(api.home, "borrow-delay"), "");
    await workflow(
      api,
      [
        {
          id: "borrow",
          name: "Borrow",
          type: "write",
          instructions: "Refresh then wait",
        },
      ],
      "codex",
    );
    api.github.open("feature");
    await trial(api, "borrow");
    await api.wait("native refresh began", () =>
      existsSync(join(api.home, "borrow-started")),
    );
    assert(!existsSync(join(api.home, "borrow-revision")));
    await api.json("runs/1/cancel");
    await api.wait("no container", () => !api.mine.containers().length);
    await api.wait("native refresh persisted after cancellation", () =>
      existsSync(join(api.home, "borrow-revision")),
    );
    assert.equal(readFileSync(join(api.home, "borrow-revision"), "utf8"), "1");
  },
);
