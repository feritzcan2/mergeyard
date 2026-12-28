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
async function containers(t, { only = true, limits = [], wrap, ...more } = {}) {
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
        PATH:
          (only ? "" : bin + ":") +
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
  writeFileSync(join(dir, "claude"), claude("/usr/local/bin/node"));
  writeFileSync(join(dir, "codex"), "#!/bin/sh\nexit 1\n");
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
  return Object.assign(api, { mine, image, project, choose, tested });
}
async function workflow(api, steps) {
  await api.json("agents", {
    version: 0,
    name: "Developer",
    agent: { model: "default", expertise: "Engineer" },
  });
  const actor = (await api.get("snapshot")).agents[0].id;
  // Only single steps are started, so the order has no meaning.
  steps = steps.map((step, i) => ({
    ...step,
    ...(step.type === "write" && { actor }),
    yes: steps[i + 1]?.id,
  }));
  await api.json("workflows", {
    repo: "org/repo",
    version: 0,
    flow: { entry: steps[0].id, steps },
  });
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
    "Building the image, step 9 of 9",
    "Starting the container",
    "Looking at the tools",
  ])
    assert(names.includes(title), title + " is not in " + names);
  assert.equal(new Set(names).size, names.length);
  assert(steps.every((s) => s.ok));
  assert.match(steps.find((s) => /step 9 of 9/.test(s.title)).body, /RUN/);
  assert.deepEqual(tried.agents, [{ id: "claude", signedOut: false }]);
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

test("a job has a Docker of its own", options, async (t) => {
  const api = await containers(t, { limits: ["--allow-docker"] });
  const tried = await api.choose({ image: api.image, docker: "on" });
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
  const files = api.mine.volumes().filter((v) => /-docker-/.test(v));
  assert.equal(files.length, 2);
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
    const wrong = await api.choose({ memory: "a lot" });
    assert.match(wrong.detail, /Enter the memory in GB as a number/);

    // The job cannot use another way either.
    await api.choose({}, "folder");
    await workflow(api, [
      command(
        "check",
        "pwd; docker ps 2>&1 && exit 1; test -w /var/run/docker.sock || exit 10",
      ),
    ]);
    api.github.open("feature");
    await trial(api, "check");
    await api.wait("a reason", (runs) =>
      /cannot run jobs in the way/.test(runs[0]?.result),
    );
    await api.choose({ image: api.image });
    const run1 = await api.ended(1);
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

    // It is off until somebody turns it on.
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
  await api.json("projects/outside", { repo: "org/repo", allow: true });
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
  assert.deepEqual(helped, { state: "solved", report: "It runs." });
  assert.equal((await container()).problem, undefined);
  await api.json("projects/way/test", { repo: "org/repo" });
  assert.equal((await api.tested()).state, "passed");
});
