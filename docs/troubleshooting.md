# When something goes wrong

Look at **Needs attention** first. It says what stopped and what to do.

| What you see                          | What to do                                                                                            |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **Technical error**                   | Read what Assistant found, solve it, then choose **Retry** on the run page. [More](#technical-errors) |
| Work waits for a computer             | See whether it is online under **Computers**. [More](computers.md#offline-restarted-or-removed)       |
| An agent is not installed             | Choose **Install** where the page offers it. [More](computers.md#install-and-sign-in-the-agent)       |
| An agent is not signed in             | Choose **Sign in**, or **Change sign-in** to replace an imported token or login. [More](computers.md#install-and-sign-in-the-agent)       |
| Codex refuses an imported login       | Create a fresh, dedicated ChatGPT login. The destination must use file credential storage; otherwise choose browser sign-in. [More](computers.md#codex-chatgpt-sign-in) |
| The settings of the containers fail   | Choose **Let Assistant solve it**. [More](containers.md#settings-that-do-not-work)                    |
| An open pull request does not run     | Look under **Skipped** in **Runs** and choose **Start workflow**. [More](workflows.md#automation)     |
| An agent cannot push or post a review | Check the project's account under **Integrations → GitHub**. [More](github.md)                        |
| Git cannot read a repository          | Check its sign-in in **Settings → General**. [More](workflows.md#repositories-that-are-not-on-github) |
| Runs take long                        | Read the suggestion of Assistant. [More](#long-runs)                                                  |

## Technical errors

A technical error says that a step could not do its work, for example because a program, a service or a sign-in is missing. No says something about the change, a technical error only about the computer.

Assistant tries to repair it by itself, where the job runs and with the rights of the job. It installs or starts what is missing, and the step goes on. The run page shows each command and what was done.

- If Assistant needs something from you, it asks in the conversation. A secret goes into a protected field, which saves it as a [variable of the project](computers.md#variables-of-a-project).
- It does not change the code or the workflow, enter passwords, accept licences or restart the computer.
- There is one repair for each run of a step, for at most an hour, and one at a time on a computer.
- If it does not work, the step stops with **Technical error**. **Retry** starts it again.

If a test command starts repairs whenever a test fails, end it with [`|| exit 10`](steps.md#test-steps).

### Problems of the computer itself

Some problems can only be solved outside of the job, for example when Docker does not run or has too little memory. Assistant then shows a plan, and nothing happens before you choose **Allow once**.

It carries out the plan with the account of the computer's user. It gets neither the code nor the variables of the project, but it can reach that user's files and sign-ins. No job starts there meanwhile, and **Stop Assistant** ends it.

Turn this off with **Assistant may ask to work outside** in the project's **Runtime**. A computer that was connected with [`--only-containers`](containers.md#allow-only-containers) never does it.

## Long runs

When a step worked for ten minutes or longer, Assistant looks at the run afterwards for time that the next runs would lose again. A suggestion appears in the conversation, on the run page and under **Needs attention**.

- **Prepare this change** asks Assistant for the change. You check and save it like any other. Nothing changes by itself.
- **Dismiss** removes the suggestion.
- **Look again** or **Look at this run** on the page of a long run starts another look. By itself, Assistant looks at a step again only when a run takes at least twice as long as the one it looked at.

### The container cannot use the computer's agent account

Use **Runtime → Test again** to read the account error. Update Codex inside the container if it cannot accept an external ChatGPT access token. A custom provider, project credential or existing container account takes precedence over automatic sharing. If that existing account expired, replace it with **Change sign-in**.

For Claude, an expired ordinary access token must first be refreshed by using Claude on the computer. A setup token is the alternative for unattended runs. If macOS refuses Keychain access, allow the connected computer process to read Claude's credential, or use a separate container sign-in.
