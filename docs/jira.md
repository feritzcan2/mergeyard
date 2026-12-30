# Jira

An issue in Jira Cloud that gets a label can start a workflow. MergeYard comments on the issue when something happens.

- [Connect Jira](#connect-jira)
- [Start work from an issue](#start-work-from-an-issue)
- [What appears in Jira](#what-appears-in-jira)

## Connect Jira

Open **Integrations → Jira** as an administrator and enter the address of your site, an email address and an API token.

- Create an account of its own for MergeYard, because comments appear under its name. In each Jira project that it works for, it must be able to see issues and add comments.
- Create the token with that account under [API tokens](https://id.atlassian.com/manage-profile/security/api-tokens). A token with scopes needs `read:jira-work`, `write:jira-work` and `read:jira-user`.
- Atlassian lets a token expire after a year at most. Enter a new one before that.

The server asks Jira every minute, so Jira does not have to reach it. Jira Data Center is not supported yet.

## Start work from an issue

Tell Assistant, for example: “Implement issues of the Jira project APP with the label ready-for-dev and open a draft PR”.

- If several repositories work for the same Jira project, name a component for each. Otherwise the same label starts work in all of them.
- Issues that already have the label when you start are skipped, and so are finished issues. Later ones start once each, even if the label comes back.
- If the issue is finished or loses the label before the work starts, nothing starts, and it can qualify again. After that, only a person stops the work.
- To run an issue again, choose **Start again** on its run. The conditions are the same as for [GitHub issues](steps.md#github-issues).

The agent gets the title, the description and the 20 newest comments. It has no access to Jira itself and does not see attachments. It puts the key of the issue into the title of the pull request, so that Jira can link it.

It also works for a project that is connected by its Git address. The change then ends on a branch instead of a pull request.

> [!WARNING]
> Add an approval before the first agent if people outside your team can create issues or set the label, for example through a service desk.

## What appears in Jira

MergeYard comments when work starts, waits for an approval, needs attention or was stopped, when it opens a pull request, and when it ends without one. It does not change the status or other fields. People approve in MergeYard or [in Slack](slack.md#approvals-by-direct-message), not in Jira.

If the account may not comment, **Needs attention** says so. MergeYard tries again for two days.

While Jira is disconnected, no issue starts work, and comments wait for up to two days. After you connect the same site again, issues that got the label meanwhile start. On another site, MergeYard skips what already has the label.
