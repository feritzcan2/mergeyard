// Local, disposable project. Commands, GitHub and Slack are never contacted.
export async function makeWorkflowExample(api) {
  const repo = "demo/payments";
  await api.call("projects", { repo });
  const commit = async (message, action) => {
    api.suggest(message, action);
    const p = await api.ask(repo, message);
    await api.apply(p.preview);
  };
  for (const [name, expertise, draftPaths] of [
    ["PR Reviewer", "Review the changes and report actionable defects.", []],
    ["Code Fixer", "Draft a small correction based on the review.", ["src/"]],
    ["Environment Verifier", "Check changes for deployment risks.", []],
  ])
    await commit("Create " + name, {
      kind: "agent",
      mode: "create",
      name,
      fields: { expertise, draftPaths },
    });
  await commit("Enable drafts", {
    kind: "project",
    operation: { type: "draftAccess", add: ["src/"] },
  });
  await commit("Review and verify changes", {
    kind: "workflow",
    flow: {
      entry: "review",
      merged: { entry: "deployed", branch: "development" },
      steps: [
        {
          id: "review",
          name: "Is the code good?",
          agent: "read",
          actor: "PR Reviewer",
          instructions: "Check the patch for incorrect behavior.",
          retry: { target: "fix", limit: 2 },
        },
        {
          id: "fix",
          name: "Fix it",
          agent: "write",
          actor: "Code Fixer",
          inputs: ["review"],
          path: "src/Invoices.cs",
          instructions: "Address the reported defect.",
          yes: "review",
        },
        {
          id: "deployed",
          name: "Check deployment risks",
          agent: "read",
          actor: "Environment Verifier",
          instructions: "Look for risks in the merged change.",
        },
      ],
    },
  });
  // Repeat attempts, a shared SHA, manual runs and older versions exercise
  // the snapshot filters. Nothing is queued on the real worker.
  let id = 0;
  const sql = [];
  const add = (
    number,
    step,
    answer,
    state = "Done",
    parent = null,
    version = 1,
    automatic = true,
    sha = number,
  ) => {
    ++id;
    sql.push(
      "INSERT INTO runs(id,repo,number,request,sha,title,state,result,created,updated) VALUES (" +
        id +
        ",'" +
        repo +
        "'," +
        number +
        ",'demo-" +
        id +
        "','" +
        sha.toString(16).padStart(40, "0") +
        "','Demo PR #" +
        number +
        "','" +
        state +
        "','Local example',unixepoch(),unixepoch());",
      "INSERT INTO bindings VALUES (" +
        [
          id,
          version,
          parent ?? "NULL",
          "'" + step + "'",
          answer ?? "NULL",
        ].join(",") +
        ");",
    );
    if (automatic)
      sql.push(
        "INSERT INTO automatic VALUES (" +
          id +
          ",'" +
          "b".repeat(40) +
          "',1,0);",
      );
    if (step === "deployed")
      sql.push("INSERT INTO merged VALUES (" + id + ",'development');");
    return id;
  };
  add(14, "review", null, "Reviewing", null, 1, false);
  add(15, "review", null, "Reviewing", null, 2);
  add(81, "review", 0, "Done", null, 1, true, 10);
  for (let i = 81; i <= 87; i++) add(i, "review", 1);
  const first = add(88, "review", 0);
  const fix = add(88, "fix", 1, "Done", first);
  const again = add(88, "review", 0, "Done", fix);
  add(88, "fix", null, "Reviewing", again);
  add(89, "review", 0);
  add(91, "review", null, "Reviewing");
  for (let i = 81; i <= 85; i++) add(i, "deployed", 1);
  add(86, "deployed", 0);
  api.sql("BEGIN;" + sql.join("") + "COMMIT;");
  return repo;
}
