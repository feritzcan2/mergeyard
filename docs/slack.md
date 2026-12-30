# Slack

MergeYard can send messages from a workflow, and people can ask for work in a channel.

- [Connect Slack](#connect-slack)
- [Messages to the author of a pull request](#messages-to-the-author-of-a-pull-request)
- [Messages to a chosen person or channel](#messages-to-a-chosen-person-or-channel)
- [Approvals by direct message](#approvals-by-direct-message)
- [Requests in a channel](#requests-in-a-channel)

## Connect Slack

Open **Integrations → Slack**. It creates the Slack app with its permissions, then links channels by name. Use a separate Slack app for each installation of MergeYard.

Assistant can plan Slack steps only while Slack is connected. If you disconnect it, steps that exist stay in the workflow. A message that needs Slack then waits, and MergeYard sends it once Slack is connected again.

## Messages to the author of a pull request

A Slack step without a recipient writes to the author. The first time, the agent **People finder** looks for that person in Slack, and the message waits until it is done.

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

- The message starts with the repository and what started the work. Your own text follows.
- It can also tell the result of earlier steps. Each agent then writes a few sentences for these people, besides its full report. Of a command, the message shows the end of the output. Ask Assistant to include the result of a step.
- To change what an agent tells people, or in which language, change the instructions of the agent's step.
- Invite the bot to a private channel first.
- If it is uncertain whether a message arrived, use **Look up** before you send it again.

## Approvals by direct message

Ask Assistant to let an approval step ask a person by name, for example: “Ask Ada in Slack before the fix starts”. It works for every kind of work: pull requests, merges, issues, Jira and schedules.

- The person gets the question with **Approve** and **Decline**, and a link to the pull request or issue. The workflow goes on as soon as they press a button.
- Only that person can answer in Slack. They need no access to MergeYard. An administrator can still answer on the run page, and the first answer counts.
- If the pull request changed in the meantime, the answer does not count and the question is closed.
- If Slack cannot deliver the question, the run page says so and the step keeps waiting there.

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
