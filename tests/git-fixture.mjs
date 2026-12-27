import { execFileSync } from "node:child_process";
import { join } from "node:path";

/** GitHub's Git object API, answered from a real local repository. */
export function gitObjects(repo) {
  const git = (args, input, env = {}) =>
    execFileSync("git", ["-C", repo, ...args], {
      input,
      env: { ...process.env, ...env },
      maxBuffer: 64 << 20,
    });
  const line = (...args) => git(args).toString().trim();
  return {
    write(path, body) {
      if (path === "/git/blobs")
        return {
          sha: git(
            ["hash-object", "-w", "--stdin"],
            Buffer.from(body.content, body.encoding),
          )
            .toString()
            .trim(),
        };
      if (path === "/git/trees") {
        const index = { GIT_INDEX_FILE: join(repo, ".git", "fixture-index") };
        git(["read-tree", body.base_tree], undefined, index);
        for (const item of body.tree) {
          if (item.sha === null) {
            git(["update-index", "--force-remove", item.path], "", index);
            continue;
          }
          const id =
            item.sha ??
            git(["hash-object", "-w", "--stdin"], item.content)
              .toString()
              .trim();
          git(
            [
              "update-index",
              "--add",
              "--cacheinfo",
              `${item.mode},${id},${item.path}`,
            ],
            "",
            index,
          );
        }
        return {
          sha: git(["write-tree"], "", index).toString().trim(),
        };
      }
      if (path === "/git/commits")
        return {
          sha: git([
            "commit-tree",
            body.tree,
            "-p",
            body.parents[0],
            "-m",
            body.message,
          ])
            .toString()
            .trim(),
        };
      if (path === "/git/refs") {
        line("update-ref", body.ref, body.sha);
        return {};
      }
    },
    read(path) {
      const [, , kind, ...rest] = path.split("/");
      const id = rest.join("/");
      if (kind === "commits")
        return { tree: { sha: line("rev-parse", id + "^{tree}") } };
      if (kind === "trees")
        return {
          tree: git(["ls-tree", "-z", id])
            .toString()
            .split("\0")
            .filter(Boolean)
            .map((row) => {
              const [meta, name] = row.split("\t");
              const [mode, type, sha] = meta.split(" ");
              return { mode, type, sha, path: name };
            }),
        };
      if (kind === "blobs")
        return {
          content: git(["cat-file", "blob", id]).toString("base64"),
        };
      if (kind === "ref")
        return {
          object: { type: "commit", sha: line("rev-parse", "refs/" + id) },
        };
    },
  };
}
