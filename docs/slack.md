# Slack

MergeYard can send messages from a workflow, and people can ask for work in a channel.

- [Connect Slack](#connect-slack)
- [Messages to the developer](#messages-to-the-developer)
- [Messages to a chosen person or channel](#messages-to-a-chosen-person-or-channel)
- [Approvals by direct message](#approvals-by-direct-message)
- [One thread for each task](#one-thread-for-each-task)
- [Requests in a channel](#requests-in-a-channel)

## Connect Slack

Open **Integrations → Slack**. It creates the Slack app with its permissions, then links channels by name. Use a separate Slack app for each installation of MergeYard.

Assistant can plan Slack steps only while Slack is connected. If you disconnect it, steps that exist stay in the workflow. A message that needs Slack then waits, and MergeYard sends it once Slack is connected again.

## Messages to the developer

A Slack step without a recipient writes to the developer of the [task](workflows.md#tasks). For a pull request that is its author, until you choose somebody else on the page of the task. The first time, the agent **People finder** looks for that person in Slack, and the message waits until it is done.

It links somebody only with proof: the same e-mail address, a Slack profile that names the GitHub user, or a full name that nobody else has. The link is saved under **Server → Developers** and counts for every project.

| If                                 | Then                                                                                            |
| ---------------------------------- | ----------------------------------------------------------------------------------------------- |
| The agent is not certain           | No message is sent, the workflow goes on, and **Needs attention** offers the people it could be |
| It found the wrong person          | Unlink them under **Developers**. The agent does not choose them again                          |
| You want another search            | Choose **Look again** under **Developers**. It also repeats after a week                        |
| A step need not report such people | Choose **Don't show again for this step** on the notice                                         |

People finder is an ordinary agent, so you can change its model and instructions. It runs on the project's computer and uses the access to Slack that its program has there. Without that it works with the list of members and their names.

## Messages to a chosen person or channel

Ask Assistant to send a message to a person by name or to `#channel`. It asks if more than one matches. Check the recipient on the step's card before you save.

Instead of a name, you can say **owner** or **developer**. The message then goes to whoever has that role in the [task](workflows.md#tasks) when the step runs. If nobody has it, or their Slack account is not known, the message is left out and the workflow goes on.

- The message starts with the repository and what started the work. Your own text follows.
- It also tells the result of the last agent before it, or of the last one in each parallel branch. The agent writes a few sentences for these people, besides its full report. If the server has a public address, a link leads to the report, for people who can sign in.
- Ask Assistant to include other steps instead, or only your own text. Of a command, the message shows the end of the output.
- This also goes to a `#channel`. Check who reads there before you send news about private code.
- To change what an agent tells people, or in which language, change the instructions of the agent's step.
- Simple Markdown works: headings, lists, bold, code and one table. A link always shows its whole address.
- Invite the bot to a private channel first.
- If it is uncertain whether a message arrived, use **Look up** before you send it again.

## Approvals by direct message

Ask Assistant to let an approval step ask a person by name, for example: “Ask Ada in Slack before the fix starts”. It works for every kind of work: pull requests, merges, issues, Jira and schedules.

- The person gets the question with **Approve** and **Decline**, what the last agent found, and a link to the pull request or issue. The workflow goes on as soon as they press a button.
- It can also ask for an answer in words, or offer 2 to 10 choices. Ask Assistant, for example: “Ask the owner which region to use, EU or US”. Later steps get the answer, and a condition can compare it.
- Ask the **owner** or the **developer** of the task instead of one fixed person. If you choose somebody else on the page of the task while the question is open, the question moves to them.
- Only that person can answer in Slack. They need no access to MergeYard. An administrator can still answer on the run page, and the first answer counts.
- If the pull request changed in the meantime, the answer does not count and the question is closed.
- If Slack cannot deliver the question, the run page says so and the step keeps waiting there.

## One thread for each task

The first message about a task to a person or a channel starts a thread there. Every later message about the same task goes under it, also questions. In a direct message, a later one names the person, so that Slack tells them about it. The page of the task links to each thread.

## Requests in a channel

Somebody mentions the app in a linked channel. The channel agent settles the request with the people in the thread, and the channel's approvers approve the result. On the map these are the steps **Define** and **Approve**.

Add what should follow by asking Assistant, for example: “After the approval an agent writes the code, runs the tests and opens a draft PR”. Without automation, a request ends with its approval.

- The work starts at the current commit of the default branch, or of the branch that the coding step names. If that branch moves on, conflicts appear in the draft pull request.
- [First results](workflows.md#first-results) wait here as well.
- The thread shows when the work starts, waits, stops or opens a pull request. **Runs → From Slack** lists the requests.
- If the work did not start or was stopped, open the request and choose **Start work**.
- The agent writes in the language of the thread unless the channel's instructions name another.

> [!WARNING]
> With **Give the agent this project’s code**, everyone who can ask in the channel can make the agent work with [the rights it has on the computer](computers.md#agents-have-full-access).
