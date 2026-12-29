# Starts and steps

What can start a [workflow](workflows.md), and what its steps do.

- [What starts a workflow](#what-starts-a-workflow)
- [Schedules](#schedules)
- [GitHub issues](#github-issues)
- [Steps that write code](#steps-that-write-code)
- [Review steps](#review-steps)
- [Test steps](#test-steps)
- [Deployment steps](#deployment-steps)

## What starts a workflow

| Start                                                | Works on                                                                             |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------ |
| A pull request opens or gets a commit                | That commit                                                                          |
| A merge                                              | The merged commit                                                                    |
| A [schedule](#schedules)                             | The latest commit of one branch                                                      |
| A [GitHub issue](#github-issues) gets a label        | The latest commit of one branch                                                      |
| A [Jira issue](jira.md) gets a label                 | The latest commit of one branch                                                      |
| A [request in Slack](slack.md#requests-in-a-channel) | The latest commit of the default branch, or of the branch that the coding step names |

Pull requests from forks never run. A workflow can have up to eight schedules and issue starts in total.

## Schedules

Tell Assistant, for example: “Check the documentation every Monday at 02:00” or “every 2 hours on weekdays”. Check the start on the map before you save.

- A schedule is a time of day or an interval of 5 to 1440 minutes, every day or on chosen weekdays. Intervals count from midnight.
- Assistant uses your browser's time zone unless you name another.
- **Run now** starts it at once, for administrators and with automation on. The next planned start stays.
- **Runs** has one row for each schedule. Open it for earlier results.

A start is skipped while earlier work of the schedule is running or waiting, or while its pull request is open. Work that is only blocked or interrupted is replaced. After the server was off, only the latest missed start runs.

When the clocks change, a daily time that does not exist moves forward by the gap, and one that comes twice runs once.

## GitHub issues

Tell Assistant, for example: “Implement issues labeled ready-for-dev”. The label must exist and have no comma in its name, and MergeYard needs [read access to issues](github.md#what-the-app-may-do).

- Issues that already have the label when you start are skipped. Later ones start once each, even if the label comes back.
- If the issue is closed or loses the label before the work starts, nothing starts, and it can qualify again. After that, only a person stops the work.
- If several starts match, the first one on the map wins.
- To run an issue again, choose **Start again** on its run, as an administrator. All its work must have ended, with no draft pull request left. The issue must still be open and have the label.

> [!WARNING]
> Add an approval before the first agent if strangers can open issues or a form sets the label.

### What schedule, issue and Jira paths can do

They can use every ordinary step. A coding step opens a draft pull request to the starting branch, and reviews can post there. Without a pull request, read the results in **Runs**. They cannot push to an existing pull request, and a Slack message needs a [chosen person or channel](slack.md#messages-to-a-chosen-person-or-channel).

## Steps that write code

A coding step opens a draft pull request to the pull request's branch. If you ask for it, it pushes to that branch itself. Later coding steps of the run go on with the same branch, and the next steps work on the pushed commit.

- What a job pushes does not start the workflow again.
- A pull request gets at most three fixes on its own branch.
- If a person pushes during a job, that commit wins, and the workflow starts again there.
- Coding steps cannot run in parallel branches.
- Without write access to GitHub, the step is a dry run and answers No.

The agent gets the results that its step builds on. Long ones are shortened in its instructions, with the whole text in a file next to the checkout. [Git and GitHub in a job](computers.md#git-and-github-in-a-job) says what each step may do in the repository.

## Review steps

A review answers No only for problems of the change itself: those it adds, makes worse, exposes or was meant to solve and does not. Older problems are mentioned separately, and coding steps leave them alone unless you ask for them.

The full report is on the run page and goes to the next steps. Agents write it in English unless the instructions of the step name another language.

## Test steps

A test step runs a command on the current commit. Its exit status decides:

| Exit status   | Answer                                                 |
| ------------- | ------------------------------------------------------ |
| 0             | Yes                                                    |
| 10            | No                                                     |
| Anything else | [Technical error](troubleshooting.md#technical-errors) |

Most test programs end with another status when a test fails, so add `|| exit 10`:

```sh
npm ci && { npm test || exit 10; }
```

The step is optional, because agents find out by themselves how to build and test a project. Without it, the complete test suite runs only if the instructions of an agent ask for it.

## Deployment steps

A deployment step waits for GitHub's deployment status of the commit in the chosen environment. Success is Yes, a failure or a timeout is No. It does not deploy anything.
