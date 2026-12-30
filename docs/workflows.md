# Projects and workflows

A project is one Git repository: on GitHub, or on [any other Git server](#repositories-that-are-not-on-github), such as GitLab or Azure DevOps. Its workflow is a map of steps. Each step ends with **Yes** or **No**, and each answer leads to the next step or to the end.

- [Set up a project](#set-up-a-project)
- [Repositories that are not on GitHub](#repositories-that-are-not-on-github)
- [Design a workflow with Assistant](#design-a-workflow-with-assistant)
- [Try a step or run the whole workflow](#try-a-step-or-run-the-whole-workflow)
- [Automation](#automation)
- [First results](#first-results)
- [Approvals](#approvals)
- [What waits for you](#what-waits-for-you)
- [Agents](#agents)
- [Developers](#developers)
- [Delete a project](#delete-a-project)

More pages: [what starts a workflow and what each step does](steps.md), [Slack](slack.md), [Jira](jira.md), [when something goes wrong](troubleshooting.md).

## Set up a project

The setup wizard opens by itself while there is no project. For another one, choose **Add project…** in the list of projects at the top of the menu.

1. **Project**: enter a name and choose a repository. [Connect GitHub](github.md) here to choose from your own. Without a connection, enter a public repository, or choose **Folder on a computer** or **Git address**.
2. **Computer**: connect the computer that runs the work, or do it later.
3. **Agent**: choose the model and reasoning of the default agent. Later projects do not ask again.
4. The agent looks at the code, its checks and the open pull requests. Answer its questions, and it draws a workflow.
5. Choose **Save workflow** when the map fits. Nothing runs before that.

[Automation](#automation) starts with the first saved workflow. MergeYard then offers to test one step on an open pull request. The test posts nothing to GitHub.

If the agent cannot work, **Continue without the agent** opens the app, where you can start from a template.

### Find your way in the menu

| Part                            | What it holds                                                                                            |
| ------------------------------- | -------------------------------------------------------------------------------------------------------- |
| The frame at the top            | The chosen project: **Workflow**, **Tasks**, **Runs**, **Needs attention**, **Runtime** and **Settings** |
| **All projects**                | The runs and problems of every project together                                                          |
| **Server** and **Integrations** | What all projects share                                                                                  |

A project marked **Manual** runs only what you start.

## Repositories that are not on GitHub

MergeYard can work with a repository on any Git server. It needs no token for that if Git on the computer is already signed in there. Choose one of these in the first step of the setup:

- **Folder on a computer**: choose the folder of a repository that you already have. On the computer that runs MergeYard, **Choose folder…** opens the usual window of the system, on Linux if `zenity` or `kdialog` is installed. Elsewhere, find the folder in the list or enter its path. MergeYard reads its `origin` and fetches a fresh copy from there for every job. Your folder stays as it is, and changes that you have not pushed are not included.
- **Git address**: enter the `https://` address, or for jobs in a folder also the SSH address, that you use with `git clone`.

MergeYard fetches with the Git sign-in of the computer, or with **Use another username and password**, which also takes an access token.

Coding steps get the same sign-in, so that the agent can push. This also holds in a container, and the agent can read it there. To prevent that, turn off **Let agents push with this sign-in**. An agent in a container then cannot push. In a folder on the computer, it can still use what Git has saved there. Other steps never get it. A container also cannot use SSH addresses. Change all of this later in the project's **Settings → General**. If the computer was connected with a list of repositories, allow the address there first with `mergeyard allow ADDRESS`.

MergeYard sees only branches and commits of such a project:

- Work starts from new commits on a branch that you name, from a [schedule](steps.md), with **Run now**, from a [Slack request](slack.md) or a [Jira issue](jira.md), not from pull requests, merge requests or issues of the Git server.
- A coding step pushes a new branch, and you open the merge request yourself. Reviews stay in MergeYard.
- MergeYard looks for new commits about once a minute while the computer is online. Commits that arrive during earlier work start together afterwards. Merging a branch that an agent pushed also counts as new commits. Work that starts while the computer is offline waits for it.
- The project stays with the computer that you chose, because its sign-in is meant for that one. If you remove that computer, choose another one in **Runtime**.
- Deployment steps are not available. Use a command step instead.

A folder that comes from GitHub becomes a normal GitHub project if GitHub is connected.

## Design a workflow with Assistant

1. Open **Workflow** and write on the line below the map what should start the work, which steps you want and where Yes and No lead.
2. Look at the draft on the map. Select a step to read its instructions, or choose **Discuss this step** to change only that one.
3. Keep writing until it fits.
4. Choose **Save workflow**. If agents, saved steps or settings change too, the button is **Apply all** and saves everything together or nothing. **Details** shows every change.

A chat message never saves anything. What starts, stops or removes something has a button of its own, such as **Start task**, **Cancel run** or **Remove agent**.

You can paste an image into the message field with Cmd+V on macOS or Ctrl+V on Windows and Linux. Check its preview, add text if needed, then choose **Send**. Remove an image with the × beside it. PNG, JPEG, GIF and WebP are supported: up to four images per message, 5 MB each and 8 MB in total. Images stay with the saved conversation; follow-up answers can use recent images within the same limits.

Assistant works on the server. You can reload or close the page meanwhile, and find the answer, or what it does now, when you come back. **Stop** ends it.

The same line is on every other page. On the page of a run, **Discuss this run** lets you ask why it failed or took long. Assistant can read what the agent did there and repeat a command on the same commit.

Good to know:

- Keep credentials out of messages.
- A change to a shared agent or a saved step reaches every workflow that uses it. Running jobs keep the earlier version.
- If a suggestion no longer fits because something else changed, Assistant says so. Ask for it again.
- A suggestion waits for 30 minutes without activity, or until the server restarts.
- The conversation is saved for each device: up to 100 exchanges, until 30 days pass without a new one. The agent itself sees the last six. **New chat** deletes the conversation and stops an answer in progress.

## Try a step or run the whole workflow

|                      | Test this step                   | Run workflow                                 |
| -------------------- | -------------------------------- | -------------------------------------------- |
| Where                | Select a step in the workflow    | The workflow page                            |
| Runs                 | One step on an open pull request | The whole workflow on an open pull request   |
| Writes to GitHub     | Never                            | Yes: pushes, draft pull requests and reviews |
| Sends Slack messages | Never                            | Yes                                          |
| Needs automation     | No                               | Yes                                          |

Both run the repository's code on the connected computer, so use them only with repositories you trust. Only one workflow run at a time works on a pull request.

## Automation

With automation on, new commits start the workflow. It is turned on when the first workflow of a project is saved.

- Stop or start it with **Workflow** in the project's **Settings → Automation**. To save a first workflow without starting it, turn this off before you save.
- **Open pull requests are skipped at first.** When automation starts or resumes, MergeYard records their current commits and waits for the next one. **Runs** lists them under **Skipped**. **Start workflow** there runs one now.
- **Agents may then write.** Coding steps push, and reviews appear on GitHub as soon as the agent posts them. This needs the [GitHub App](github.md#github-app) or a token that may write.
- **Use one installation for each repository.** Two with automation would both do the work.

An update from a version that had a switch for publication turns automation off in projects that had publication off. Start it there again when the agents may write.

## First results

The first result of a new or changed step waits for you before the workflow goes on. What the agent already pushed or posted on GitHub is not held back. A report in a Slack thread is.

**Always accept first results** on the run page turns this off for the whole project. To turn it on again, set **First results** to **Wait for review** in **Settings → Automation**.

## Approvals

An approval step asks a person and waits. The run page says which step follows each answer.

A step can also ask for words or offer choices. An answer continues like an approval, and later steps can use it.

With Slack connected, the step can [ask one person there](slack.md#approvals-by-direct-message), also the owner or the developer of the [task](#tasks).

If you check **Always approve this step** when you approve, later runs do not ask, also not in Slack. The step asks again when its question changes, or after **Ask again** in **Settings → Automation**.

## Tasks

Everything that starts a workflow is a task. **Tasks** lists them with their people and how they stand, what changed last on top. Open one to see everything that ran for it. **Runs** lists the same work by what ran when.

- These stay the same task: new commits on a pull request, its merge, a pull request that an agent opened for an issue or for another pull request, and an issue that starts again.
- These are a new task each time: a start of a schedule or for new commits on a branch, and a request in Slack. Earlier starts of a schedule are listed only while they need something or have a pull request.

A task can have two people. Change them under **Details** on the page of the task.

| Started by              | Owner: asked for the work | Developer: takes care of the code |
| ----------------------- | ------------------------- | --------------------------------- |
| Pull request            | Its author                | Its author                        |
| Slack request           | Who asked                 | Nobody                            |
| GitHub issue            | Its author                | Its assignee                      |
| Jira issue              | Its reporter              | Its assignee                      |
| Schedule or new commits | Nobody                    | Nobody                            |

The page of a task has a section for each service: its issue and pull requests on GitHub, its issue in Jira, and its request and threads in Slack.

A bot never becomes owner or developer. Neither role gives access to MergeYard. Steps tried on their own and questions to an agent are no tasks.

## What waits for you

**Needs attention** lists what waits for your answer, then work that stopped or needs a setting. The number beside it counts both.

**Notify me** shows a browser notification while the page is open in the background. The Mac app shows the count on its Dock icon. Nothing is reported while the page or the app is closed.

## Agents

Every agent uses the default agent's model until you give it its own. Change either under **Agents**: **Change default** for all, or open a single agent. A change applies from the next conversation.

- Assistant can have its own model: open it below the message field. **Use default agent** goes back.
- MergeYard comes with six agents: Code reviewer, QA tester, Security reviewer, Software engineer, Documentation writer and Delivery lead. Edit or remove them like your own. **New agent** offers a removed one as a template.
- The list of Codex models comes from the connected computers.
- When the default agent changes to another program, agents that followed it keep the model they had.

## Developers

**Server → Developers** lists everyone who opened a pull request in a watched project. Under **Start automation for**, choose everyone or only the developers that are on.

- With the second choice, new developers start off. Turning one on starts their open pull requests that arrived in the meantime. Turning one off lets running work finish.
- A pull request that a job opened counts for the developer whose change it was opened for.
- Tests that you start yourself and requests from Slack do not depend on this.

To leave people out of one project only, use **Skip authors** in its settings.

## Delete a project

Open **Settings → General** and choose **Delete project…**. This cannot be undone, but an earlier [backup](maintenance.md) still has the project.

| Deleted                                                    | Kept                                                        |
| ---------------------------------------------------------- | ----------------------------------------------------------- |
| Workflow, settings, runs, Slack requests and channel links | The repository, its pull requests and the messages in Slack |
| Access of people who were invited to it                    | Agents and saved steps that all projects share              |
|                                                            | The copy of the repository on the computer                  |
