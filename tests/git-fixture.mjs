import { spawn } from "node:child_process";

/** Git over HTTP from a real bare repository, for `/org/repo.git`. A token of
 * the App opens it. Every push is kept with the token that made it. */
export function gitHttp(repo, pushes = []) {
  return (req, res, github) => {
    const url = new URL(req.url, "http://localhost");
    if (!url.pathname.startsWith("/org/repo.git/")) return false;
    const [, token] = Buffer.from(
      (req.headers.authorization ?? "").replace("Basic ", ""),
      "base64",
    )
      .toString()
      .split(":");
    const limits = github.tokens.get(token);
    const push = req.url.includes("git-receive-pack");
    if (!limits) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="GitHub"' });
      res.end();
      return true;
    }
    if (push && limits.permissions.contents !== "write") {
      res.writeHead(403).end("Write access to repository not granted.");
      return true;
    }
    if (push && req.method === "POST") pushes.push(token);
    const cgi = spawn("git", ["http-backend"], {
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: repo,
        GIT_HTTP_EXPORT_ALL: "1",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.receivepack",
        GIT_CONFIG_VALUE_0: "true",
        PATH_INFO: url.pathname.replace("/org/repo.git", ""),
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
        GIT_PROTOCOL: req.headers["git-protocol"] ?? "",
        REMOTE_ADDR: "127.0.0.1",
      },
      stdio: ["pipe", "pipe", "inherit"],
    });
    req.pipe(cgi.stdin);
    cgi.stdin.on("error", () => {});
    let head = Buffer.alloc(0);
    const read = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      cgi.stdout.off("data", read);
      for (const line of head.subarray(0, end).toString().split("\r\n")) {
        const [name, value] = line.split(": ");
        if (name === "Status") res.statusCode = parseInt(value);
        else res.setHeader(name, value);
      }
      res.write(head.subarray(end + 4));
      cgi.stdout.pipe(res);
    };
    cgi.stdout.on("data", read);
    return true;
  };
}

/** The same at another address, for one person with a password. Answers false
 * for everything else. `asked` gets each "name:password". */
export function privateGit(repo, path, right, asked = []) {
  const backend = gitHttp(repo);
  const permissions = { contents: "write" };
  const tokens = new Map([["right", { permissions }]]);
  return (req, res) => {
    if (!req.url.startsWith(path + "/")) return false;
    const given = Buffer.from(
      (req.headers.authorization ?? "").replace("Basic ", ""),
      "base64",
    ).toString();
    asked.push(given);
    const token = given === right ? "right" : "wrong";
    const authorization =
      "Basic " + Buffer.from("x:" + token).toString("base64");
    const headers = { ...req.headers, authorization };
    Object.defineProperty(req, "headers", { value: headers });
    req.url = "/org/repo.git" + req.url.slice(path.length);
    return backend(req, res, { tokens });
  };
}
