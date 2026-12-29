// Stand-ins for the providers in the real Docker import test. The server,
// connection, operations, private files and container lifecycle are real.
export const subscriptionProgram = (provider) => `#!/usr/local/bin/node
const fs = require("node:fs");
const path = require("node:path");
const provider = ${JSON.stringify(provider)};
const args = process.argv.slice(2);
const say = (value) => console.log(JSON.stringify(value));
if (args.includes("--version")) {
  console.log(provider + " 1.0");
} else if (provider === "claude") {
  const signedIn = process.env.CLAUDE_CODE_OAUTH_TOKEN === "container-subscription";
  if (args[0] === "auth") say({ loggedIn: signedIn, authMethod: "oauth_token" });
  else {
    process.stdin.resume();
    process.stdin.on("end", () => say({ type: "result", subtype: "success", is_error: !signedIn }));
  }
} else {
  const file = path.join(process.env.CODEX_HOME, "auth.json");
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (method === "config/read") return say({ id, result: { config: { cli_auth_credentials_store: "file" } } });
    if (method === "account/read") {
      if (params.refreshToken) {
        const auth = JSON.parse(fs.readFileSync(file, "utf8"));
        auth.tokens.refresh_token = "container-refreshed";
        auth.last_refresh = new Date().toISOString();
        fs.writeFileSync(file, JSON.stringify(auth));
      }
      return say({ id, result: { account: fs.existsSync(file) ? { type: "chatgpt" } : null, requiresOpenaiAuth: true } });
    }
    if (id) say({ id, result: {} });
  }).on("close", () => process.exit());
}
`;

// Native and container programs for account sharing. No real credentials or
// model calls; only the Docker transport and MergeYard are real.
export const borrowedProgram = (
  provider,
  native = false,
) => `#!${native ? process.execPath : "/usr/local/bin/node"}
const fs = require("node:fs"), path = require("node:path");
const native = ${native}, provider = ${JSON.stringify(provider)};
const args = process.argv.slice(2), say = (v) => console.log(JSON.stringify(v));
if (args.includes("--version")) return console.log(provider + " 1.0");
if (provider === "claude") {
  const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (args[0] === "auth") return say({loggedIn:!!token && token !== "expired",authMethod:"oauth_token"});
  process.stdin.resume();
  process.stdin.on("end", () => say({type:"result",subtype:"success",is_error:!token,result:"Borrowed Claude " + token}));
} else {
  let access, experimental = false, original, replies = 0;
  const own = path.join(process.env.CODEX_HOME || path.join(process.env.HOME, ".codex"), "auth.json");
  const revision = path.join(process.env.HOME, "borrow-revision");
  const token = () => {
    const n = fs.existsSync(revision) ? +fs.readFileSync(revision,"utf8") : 0;
    return "header." + Buffer.from(JSON.stringify({exp:4102444800,
      "https://api.openai.com/auth":{chatgpt_account_id:"borrowed-account",chatgpt_plan_type:"plus"}, n})).toString("base64url") + ".borrowed-secret";
  };
  require("node:readline").createInterface({input:process.stdin}).on("line", line => {
    const {id,method,params,result} = JSON.parse(line);
    if (method === "initialize") { experimental = !!params.capabilities.experimentalApi; return say({id,result:{}}); }
    if (method === "getAuthStatus" && native) {
      const respond = () => {
        if (params.refreshToken) fs.writeFileSync(revision, String((fs.existsSync(revision) ? +fs.readFileSync(revision,"utf8") : 0) + 1));
        say({id,result:{authMethod:"chatgpt",authToken:token(),requiresOpenaiAuth:true}});
      };
      if (params.refreshToken && fs.existsSync(path.join(process.env.HOME, "borrow-delay"))) {
        fs.writeFileSync(path.join(process.env.HOME, "borrow-started"), "rotation started");
        return setTimeout(respond, 5000);
      }
      return respond();
    }
    if (method === "config/read") return say({id,result:{config:{cli_auth_credentials_store:"file"}}});
    if (method === "model/list") return say({id,result:{data:[]}});
    if (method === "account/login/start") {
      if (!experimental || params.type !== "chatgptAuthTokens" || params.chatgptAccountId !== "borrowed-account")
        return say({id,error:{message:"Wrong external login"}});
      if (params.refreshToken || params.refresh_token) throw new Error("refresh token reached container");
      access = params.accessToken; return say({id,result:{type:"chatgptAuthTokens"}});
    }
    if (method === "account/read") return say({id,result:{account: access || native || (fs.existsSync(own) && fs.readFileSync(own,"utf8") !== "expired") ? {type:"chatgpt"} : null, requiresOpenaiAuth:true}});
    if (method === "thread/start") return say({id,result:{thread:{id:"borrowed-thread"}}});
    if (method === "turn/start") {
      if (!access || fs.existsSync(own)) throw new Error("Expected in-memory computer token");
      original = access;
      say({id,result:{turn:{id:"borrowed-turn"}}});
      for (const id of ["refresh-request", "refresh-parallel"])
        say({id,method:"account/chatgptAuthTokens/refresh",params:{reason:"unauthorized",previousAccountId:"borrowed-account"}});
      return;
    }
    if (id === "refresh-request" || id === "refresh-parallel") {
      if (!result || result.accessToken === original || result.chatgptAccountId !== "borrowed-account") throw new Error("Refresh failed");
      if (++replies < 2) return;
      say({method:"item/completed",params:{threadId:"borrowed-thread",turnId:"borrowed-turn",item:{type:"agentMessage",id:"message",text:"Borrowed and refreshed " + original + " " + result.accessToken}}});
      return say({method:"turn/completed",params:{threadId:"borrowed-thread",turn:{id:"borrowed-turn",status:"completed"}}});
    }
    if (id) say({id,result:{}});
  }).on("close", () => process.exit());
}
`;
