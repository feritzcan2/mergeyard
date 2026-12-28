# Projects and workflows

A workflow is a map of steps. It can start on a schedule, when a GitHub issue gets a label, when a pull request opens or changes, after a merge or from a Slack request. Each step ends with Yes or No, and each answer leads to the next step or to the end.

- [Set up a project](#set-up-a-project)
- [Agents](#agents)
- [Design a workflow with Assistant](#design-a-workflow-with-assistant)
- [Schedules and GitHub issues](#schedules-and-github-issues)
- [Steps that write code](#steps-that-write-code)
- [Review steps](#review-steps)
- [Test steps](#test-steps)
- [Try a step or run the whole workflow](#try-a-step-or-run-the-whole-workflow)
- [Automation](#automation)
- [First results](#first-results)
- [Approvals](#approvals)
- [What waits for you](#what-waits-for-you)
- [Slack](#slack)

## Set up a project

Without a project, MergeYard opens the setup wizard. **Add project…** opens it again for each further one. It is in the list of projects at the top of the menu. The wizard has three steps:

- **Project**: enter a name and choose a GitHub repository. GitHub can be connected here to choose from your own repositories, with a GitHub App or a read-only token. Without either, enter a public repository.
- **Computer**: connect the computer that runs the project's work, or do it later.
- **Agent**: choose the model and reasoning of the default agent. Every project shares it, so later projects do not ask again.

Then the agent begins. It looks at the code, its checks and the open pull requests, asks a question or two and suggests a workflow. It covers pull requests and also merges to each main branch, with a check of the deployment where there is one. Press one of the answers it offers or write your own. The suggestion appears as a map and changes with what you say. No run starts before you select **Save workflow** below the map. The changes that the agent offers below it are optional.

With the first project, the window shows only this conversation. The menu appears when the first workflow is saved. If the agent cannot work, **Continue without the agent** opens the app without one, where you can start from a template. After the first workflow is saved, MergeYard offers to test one of its steps on an open pull request. The test posts nothing to GitHub.

In the menu, the frame at the top holds the project you chose and the pages that show only this project: **Workflow**, **Runs**, **Needs attention**, **Runtime** and **Settings**. MergeYard opens with the workflow of the project you chose last. The list there also says how much needs attention in each project, and which ones run only what you start (**Manual**). **All projects** shows the runs and problems of every project together. **Workflow**, **Runtime** and **Settings** then open for the project you chose last. Everything under **Server** and **Integrations** is shared by all projects.

To delete a project, open **Settings → General** and choose **Delete project…**. Its work stops, and MergeYard deletes its workflow, settings, runs, Slack requests and channel links. People who were invited to it lose access. This cannot be undone, but a [backup](maintenance.md) from before still has it all. The repository, its pull requests and the messages in Slack stay, and so do the agents and saved steps that all projects share. A computer that worked for the project keeps its copy of the repository. If you add the same repository again, it starts without a workflow or history.

## Agents

Agents, Assistant and Slack use the default agent. Change it under **Agents → Change default**, or give a single agent its own model and reasoning there. A change applies to the next conversation.

MergeYard always shows the model and reasoning that an agent runs with. The models of Codex come from the connected computers. An agent that changes to Codex without a model gets the one that Codex uses there, and it stays with it until someone changes it. When the default agent changes to another program, agents that followed it keep the model that they had.

Assistant can have its own choice too: open the model below its message field. It applies in every project from the next message on, and Slack and the agents keep theirs. **Use default agent** returns to the default.

MergeYard comes with six shared agents: Code reviewer, QA tester, Security reviewer, Software engineer, Documentation writer and Delivery lead. They follow the default agent. Edit or remove them under **Agents** like your own. A removed one does not come back by itself, but **New agent** then offers it as a template.

## Design a workflow with Assistant

Open the project's **Workflow** and describe the trigger, the steps and where Yes and No lead on the line below the map. The conversation opens above that line, and **Conversation** closes and opens it. The same line is on every other page. It follows the project of the page, and on the page of a run it asks about that run. An entry of **Needs attention**, a step of the map or an agent that you select is what your next message is about, until you take it off the line. Select a step to see its details beside the map, and **Discuss this step** to focus a request. You can refine an unsaved workflow over several messages. The proposal is drawn as a draft of the map. Select a step to read its full instructions. In a saved workflow, the cards say which steps are new or changed. What the map cannot show, such as automation that starts, is listed beside the button below it.

A suggestion is saved with one press on that line, and never by a chat message. **Save workflow** saves the workflow. When agents, saved steps or settings belong to it, **Apply all** saves everything together or, if something changed meanwhile, nothing. The line names what matters most, such as an effect on other projects, and **Details** shows the texts and every workflow that changes. What starts or stops work or removes something comes afterwards with a button of its own, such as **Start task**, **Cancel run** or **Remove agent**.

An answer goes on when somebody changes a connection, the workflow or another setting in the meantime. Assistant then prepares its suggestion for the current settings, and it does not replace a workflow that it has not read. If the suggestion no longer fits, the answer stays and says so. A suggestion that already waits for you stays valid when a connection changes. After other changes, ask for it again.

Assistant runs on the project's computer, with the default agent unless you chose another model below the message field. It can also read MergeYard and propose changes. Open a run and choose **Discuss this run** to ask why it failed or took long: Assistant reads what the agent did there, with the output of its commands, and can repeat a command on the same commit. Names, the selected step and pending suggestions are resolved locally. Keep credentials out of messages.

Changes to a shared agent or a saved step reach every linked workflow. Running jobs keep their original definitions. A pending suggestion stays available on that device for 30 minutes of inactivity or until the service restarts.

After an answer, the copy of the code and the container it ran in stay for three minutes, so that the next message can go on there right away. A new commit on the default branch, other settings of the project or **New chat** start afresh. The conversation itself is saved for each device and scope, up to the last 100 exchanges, until 30 days pass without a new one. **New chat** deletes it, and first stops an answer that is still in progress. Each message starts a new conversation of the agent with up to six recent exchanges of the conversation. While it works, the chat shows its commands, tool calls and notes. They are deleted when the turn ends.

## Schedules and GitHub issues

Ask Assistant to “Check the documentation every Monday at 02:00” or “Implement issues labeled ready-for-dev”. A workflow can have up to eight schedules and issue triggers in total. Check the start and the steps on the map before saving.

**Schedules** use a local time or an interval of 5–1440 whole minutes, every day or on selected weekdays. Ask for “every 10 minutes” or “every 2 hours”. Intervals count local clock minutes from midnight: 10 gives :00, :10, :20; 120 gives even local hours. The count resets at the next midnight. Missing interval times are skipped and repeated interval times run once, at their first occurrence. Assistant uses your browser’s time zone unless you name another. For a daily time, when the clock jumps forward, a missing time moves forward by the gap. A repeated time runs once, at its first occurrence. Turning automation on or changing the time or interval starts from then. After downtime only the latest missed start runs. A schedule skips a start if earlier work is queued, running or waiting for a decision or timer. It also skips when the outcome is uncertain or the PR is still open. **Runs** shows which PR is open. If only blocked or interrupted work remains, the next start replaces it.

Frequent schedules are grouped into one expandable row in **Runs**. The server reserves a separate history allowance for each schedule (five recent starts initially, up to 25 when loading older history), alongside the ordinary 200–1,000-run window. Active work and work needing attention stay visible. Direct run links still open older results. Records are retained: requests, their sources, runs and associated results and events grow with each start. There is no automatic cleanup.

A schedule uses exactly one of `time: "12:10"` and `every: 10`. `days` and `zone` apply to both. A message step stores `recipient: {"team":"T…","id":"U…","name":"Ferit Özcan"}` (a channel uses its C/G ID and a `#name`). Assistant accepts the name only and the server fills the IDs. Changing the recipient is shown in the review and requires a new first-result trial. Without a chosen recipient, PR and merge messages still go to the PR author and Slack requests still use their thread. Trials name the destination and send nothing. A chosen recipient gets at most three messages for one PR or started piece of work. Delivery that may have succeeded is never retried automatically: use lookup, then explicit resend only if missing. Public channels can be joined by the bot; invite it to private channels first.

On schedule and issue paths, **deployment** polls GitHub deployments for the pinned starting commit, including after a coding step and the named environment; it does not deploy anything. It takes Yes on success, No on failure/error or timeout, and otherwise waits. Conditions use the pinned starting branch for `base` and `head`; `path` matches files changed by earlier coding steps (empty before any change). `author`, `title` and `label` use the issue snapshot; schedules have an empty author and labels, and their local date as title. `outcome` and `output` read guaranteed earlier steps just as on other paths. Negation works normally, including for empty labels and paths.

With automation on, an administrator can choose **Run now** on a saved schedule to start real work under the same rules without moving the next planned start.

**Issues** need [Issues read access](github.md) and one existing GitHub label without commas. The first complete scan skips issues that already match. Later scans start each issue once, even if the label returns. The first matching trigger on the map wins. If someone closes the issue or removes the label before work starts, it can qualify again. After work starts only a person can stop it. Add an approval before the first agent if outsiders can open issues or a form adds the label.

Both paths start from one branch. A coding step opens a draft PR back to that branch. Reviews can post on that PR. Without a PR, read the results in **Runs**. Every ordinary step can follow these starts, including approvals, waits, conditions, parallel branches and joins, deployments, saved steps, subflows, retries, inputs and outputs. A Slack message requires one chosen person or channel. These paths cannot push to an existing PR branch.

Retry a blocked start in **Needs attention**. An administrator can also choose **Start again** on an issue run once all its work has ended and no draft carries it. It uses the current workflow and issue text. The issue must still be open and have the label. If the issue closes or loses its label after the restart is accepted, **Runs** shows why it was skipped.

## Steps that write code

A coding step opens a draft PR to the pull request's branch, or pushes to that branch itself if you ask for it. Later coding steps of the same run continue on the same branch and PR. MergeYard reads the result from GitHub, and the next steps run on the pushed commit. The run page links to it. If an agent forgot to push or to open the PR, it is reminded once. Coding steps cannot run in parallel branches.

A draft PR from a job does not start the pull request path, and a commit that a job pushed does not start the workflow again. MergeYard recognizes the commit by the job's branch and the committer's email. A pull request receives at most three fixes on its own branch. If a person pushes a newer commit during a job, that commit wins and the workflow starts again there.

[Git and GitHub in a job](computers.md#git-and-github-in-a-job) says what each step may do in the repository.

An agent's prompt holds the results that its step builds on: those chosen in the workflow and, for a coding step, the result of the step that answered No before it. A long text, such as the output of a failed test, is shortened there. All of it is in a file in the job's folder, next to the checkout and not in it. The other steps that ran before are only named, each with its file. MergeYard keeps up to 4 MB of a script's output for this. Of longer outputs it keeps the latest 200.

## Review steps

A review answers No only for problems of the change itself: those that it adds, makes worse, makes reachable or was meant to solve and does not. Older problems are mentioned separately, and a coding step leaves them alone unless its instructions ask for them. If an earlier review on the PR already describes a finding, the new one names it in one line and links to it. The full report is on the run page and goes to the next steps.

Agents write their results and what they publish on GitHub in English, whatever the language of their instructions. For another language, say so in the instructions of the step.

## Test steps

An agent finds out by itself how a project is built and tested, from the project's own documentation and build files. A test step is optional. Add one after the coding step if an exact command should decide how the workflow goes on, for example `npm ci && { npm test || exit 10; }`. Without one, MergeYard runs the complete test suite only if the instructions of an agent step ask for it. A test step runs on the commit that the agent pushed. Exit status 0 answers Yes and 10 answers No. Any other status is a [technical error](#technical-errors).

## Technical errors

A step that cannot do its work does not answer No. If a program, a service or a sign-in that it needs is missing on the computer, an agent reports a technical error. That also counts where the instructions of the step ask for a No in this case. A script does the same with every exit status other than 0 and 10. No tells you something about the change, and a technical error only about the computer.

Assistant then repairs it by itself. It works in the folder of the job, on the computer that runs it, looks for the cause and installs or starts what is missing, for example a program, a service or the version of a tool that the project asks for. It has the rights of the job and installs with the account that the computer was [connected with](computers.md#agents-have-full-access). Then the step goes on: an agent continues where it stopped, and a script runs again in a clean checkout. While it works, the run page says so in a box of its own above the other activity, with each command. Afterwards the box shows what was done, or what a person has to do. The same work shows in the conversation with Assistant. If it needs something from you, it asks there. A secret goes into a protected field, which saves it as a variable of the project, and the step then starts again. It can also suggest other settings for how the jobs run. You see what changes and approve it with one button. MergeYard tests the settings, uses them once they pass, and starts the step again.

Some problems can only be solved on the computer itself, such as how much memory Docker has. **Assistant may ask to work outside** in the project's Runtime is for that. It is on until you turn it off, and nothing happens there without your approval. Assistant shows a plan in the conversation, and **Allow once** lets a new conversation of it carry out that plan with the account of the computer's user. It gets neither the code nor the variables of the project, but it can reach the files and sign-ins of that user. No job starts on the computer meanwhile, each command shows, and **Stop Assistant** ends it. MergeYard keeps who approved what. A computer that was connected with `--only-containers` never does this.

The same setting helps when no job can start at all, for example because Docker does not run. Assistant cannot open in a container then, so the computer itself says what would help. The project's Runtime and the conversation show that plan, and **Allow once** lets Assistant carry it out.

It also helps when the test of new settings fails because of the computer, for example because Docker there has no Buildx. The plan then stands next to the failed test, and once Assistant has solved it, MergeYard tests the same settings again.

There is one repair for each run of a step, for at most an hour, and one at a time on a computer. It does not change the code or the workflow, and it does not enter passwords, accept licences or restart the computer. If the cause is there, or the repair does not work, the step stops with **Technical error**. It appears under **Needs attention** with what Assistant found and what a person has to do. **Retry** on the run page then starts the step again.

Assistant uses the model that you chose for it, or the default agent. The time and the tokens of a repair do not count for the limits of the step. A test command that ends with another status when a test fails starts a repair as well, so end it with `|| exit 10`.

## Long runs

When a step with an agent or a script has worked for ten minutes or longer, Assistant looks at the run once it has ended. It reads what the agent did, compares it with earlier runs and looks for time that the next runs would lose again, for example something that the agent has to find out every time. It also reports what was broken and had to be worked around. It also notes which programs were missing where the run worked. The conversation of the project shows that it is looking and what it does. If a change helps, the suggestion arrives there and opens the conversation, unless you are writing somewhere else. It is also on the run page under **Suggestion from Assistant** and under **Needs attention**. Otherwise the conversation and the run page say that there is nothing to suggest.

Assistant changes nothing by itself. **Prepare this change** asks it for the change, which you check and save like any other one. A suggestion for the project's code or for the computer says what to change there. **Dismiss** removes it from the list, and so does a change of the step. If only the settings of the project's [containers](computers.md#run-jobs-in-containers) have to change, for example for a missing program, it is done once they do.

Each step gets one look by itself. After that you decide: **Look again** or **Look at this run** on the page of a long run starts another one, also after the step changed. A look that failed does not count. Assistant uses the model that you chose for it, or the default agent, and the tokens count there. It only reads, on the project's computer and at most one run at a time. You can also ask at any time why a run took long.

## Try a step or run the whole workflow

To test one step, select it in the workflow and choose **Test this step**, or ask Assistant. You choose an open PR. This test never publishes on GitHub, sends no Slack message and never advances the workflow. A coding step in it is a dry run.

To run the whole workflow, choose **Run workflow** on the workflow page and an open PR. This is a real run, the same as automation starts for a new commit: agents push, open draft PRs and post reviews, and Slack messages are sent. It needs automation to be on, and only one run at a time works on a PR.

Commands run repository code on the connected computer. Use trusted repositories only.

## Automation

Automation is on by default. It starts when the first workflow of a project is saved, and new commits then trigger that workflow. The first successful scan records the current commits of open PRs without starting jobs. The same applies after automation resumes.

**Runs** lists these PRs under **Skipped**, together with those whose author is skipped in the project or whose developer is off. **Start workflow** runs the real workflow on the current commit of one of them, as **Run workflow** does. It counts for that commit only. A PR leaves the group when its workflow starts or when it is closed.

To save a workflow without starting it, first turn **Workflow** off in the project's **Settings → Automation**, or ask Assistant to keep the project manual. You stop and start automation in the same place.

Once automation is on, every coding step can write to the repository, and reviews appear on GitHub as soon as the agent posts them. To test single steps first, keep the project manual, because the test of a step never writes to GitHub. Writing requires the [GitHub App](github.md#github-app) or a separate GitHub write token. Only one installation should run automation for a repository.

Earlier versions had a separate switch for publication. An update turns automation off in every project that ran with publication off, so that nothing starts to write by itself. Start automation there again when the agents may write. An update never starts automation: a project that already has a workflow keeps its setting.

## First results

The first result of a step with new settings waits for you before the workflow goes on. It does not hold back what the agent already published. A report in a Slack thread is held.

**Always accept first results** on the run page turns this review off for the whole project when you accept the result, so later messages and reports are sent without it. Results that already wait still need your answer. To turn the review on again, set **First results** to **Wait for review** in **Settings → Automation**.

## Approvals

An approval step asks a person. It has **Always approve this step** above its answers. If it is checked when you approve, the step is approved in every later run without asking anyone, also in Slack, and whatever follows Yes starts by itself. The step asks again when its question changes, or after **Ask again** in **Settings → Automation**.

## What waits for you

**Needs attention** lists what waits for your answer, followed by work that stopped or needs a setting. The number beside it and the tab title count both. **Runs** shows what waits for your answer above everything else. Before you answer, the run page says which step follows each answer.

**Notify me** also shows a browser notification when something new waits while the page is open in the background. The Mac app shows the count on its Dock icon instead. Neither reports anything while MergeYard's page or app is closed.

If a workflow step need not report people without a Slack account, choose **Don't show again for this step** on that notice. **Show again** on the same page brings such notices back.

## Developers

**Server → Developers** lists everyone who opened a pull request in a watched project. The list is shared by all projects. With **Start automation for** you choose between everyone, which is the default, and only the developers that are on.

With the second choice, new developers start off. Turning one on starts their open pull requests that arrived in the meantime. Turning one off lets running work finish. A pull request that a job opened belongs to the developer of the change that it was opened for. Tests that you start by hand and requests from Slack do not depend on this choice. Going back to everyone does not start what waited until then. The next commit does, or **Start workflow** under **Skipped** in **Runs**.

**Skip authors** in the settings of a project still leaves people out of that one project.

## Slack

Set up Slack under **Integrations → Slack**. It creates the Slack app with its permissions, then links channels by name. Use a separate Slack app for each installation. Assistant learns about Slack only while both of its tokens are saved, and can plan Slack steps only then. If you disconnect Slack later, the steps stay in the workflow and Assistant can still change or remove them.

### Messages to the author of a pull request

Without a chosen recipient, a Slack step of a pull request sends a direct message to the author. Nobody has to enter who that is. The first message to somebody waits while the agent **People finder** looks for them in Slack. It comes with the connection to Slack and is an ordinary agent, so you can change its model and instructions under **Agents**, or choose another one under **Server → Developers**. It runs on the project's computer and uses the access to Slack that its program has there. Without such access it still has the list of members and their names.

It links a person only with proof: the same e-mail address, a Slack profile that names the GitHub user, or a full name that nobody else has. The link is saved with the developer under **Developers** and counts for every project. If the agent is not certain, no message is sent, the workflow goes on, and **Needs attention** offers the people it could be. The same person is searched again after a week, or when you choose **Look again** under **Developers**. Unlink a wrong person there, and the agent does not choose them again.

### Messages to a chosen person or channel

Ask Assistant to send a message to a person by name or to `#channel`. It resolves the name in the connected workspace and asks if more than one matches. The same step can serve a PR path and a schedule or issue path. The message contains only the text you chose, prefixed with the repository and source; no agent output is inserted. Its recipient appears on the map and in the plan review. For a schedule or issue path, choosing a recipient is required.

### Requests in a channel

A linked channel has an agent, the default agent on the project's computer. With **Give the agent this project’s code** it also gets a copy of the default branch. Everyone who can ask in the channel can then make it work with that computer's rights. The agent writes in the language of the thread, unless the channel's instructions name another one. **Runs** lists every request, and **From Slack** shows only them. Open one to read the thread and each step that the agent took for an answer.

The channel adds a path to the project's **Workflow** map. **Define** is the channel agent, which settles the request with the people in the thread. **Approve** asks the channel's approvers under the definition. Every step type of the other paths can follow or go between them. Add them by asking Assistant, for example "after the approval an agent writes the code, runs the tests and opens a draft PR". Without automation, a request ends with its approval.

This work belongs to the request and not to a pull request. It starts at the current commit of the default branch, or of the branch that the coding step names, and keeps that commit until the end. The coding step opens a draft PR to that branch, and later steps work on the commit it pushed. If the branch moves on in the meantime, conflicts appear in the draft PR. Automation, publication and the review of first results apply as on the other paths.

The thread shows when the work starts, waits, stops or opens a PR. If the work could not start or was stopped, open the request and choose **Start work**. If it could not start, you can also mention the app in the thread. The agent then answers again, and the work follows from that answer.
