# Connect GitHub

Connect GitHub under **Integrations → GitHub**, or in the setup wizard. There are two ways: a GitHub App of your own, or access tokens of one or more accounts. **Save and check** asks GitHub before it replaces a saved value. Everyone who can use the account of the MergeYard service can read the saved credentials.

## GitHub App

Private organizations should connect GitHub with an app instead of personal access tokens. It does not depend on one person's account, and its owner chooses the repositories on GitHub. Under **Integrations → GitHub**, choose **GitHub App**, enter the organization and choose **Create GitHub App**. Once an account is connected, this choice is under **Add account**. An owner of the organization confirms it on GitHub and installs it on the repositories. Every installation of MergeYard creates its own app. The app can only be installed in the account that owns it.

### What the app may do

The app asks for write access to Contents and Pull requests, and read access to Deployments, Metadata and Issues. It has no webhook. For each repository MergeYard requests separate tokens for reading, reviewing and writing code. They last an hour and reach only that repository. A job on a connected computer receives the one for its step. The app's private key never leaves the server. Commits, draft PRs and reviews appear under the app's name. To let agents change files in `.github/workflows`, give the app write access to Workflows on GitHub and accept the new permission in its installation.

For an existing app, its owner opens the app’s **Permissions & events** on GitHub, sets **Repository permissions → Issues** to **Read-only** and saves. The installation owner approves the new permission on GitHub. Under **Integrations → GitHub**, check the connection again. Until then only issue triggers wait.

### Repositories without the app

Where the app is not installed, MergeYard uses the default tokens. The saved read token then goes to the connected computers, so give it no more access than reading needs. If the app is installed but suspended or rejected, work on that repository stops. It does not continue with a token. The private key is stored in an owner-only file and is not part of backups. **Remove GitHub App** deletes the key from this installation. Delete the app itself on GitHub.

## Accounts with tokens

**Integrations → GitHub** shows who MergeYard can be on GitHub, and below each account the projects that work as it. One account is the default. Choose **Add account** for another one and enter a read-only token, and a publication token if agents may write as this account. The same user can be added more than once under different names, for example with one fine-grained token for each organization.

For fine-grained tokens, grant the read token Issues read access and give the publication token the same access if agents need to read issues while publishing.

A project says when its account cannot do everything there. Choose another account under **Move to…** next to the project, or in the settings of the project. If an account cannot reach a repository or may not write to it and another saved one can, the page offers that one. GitHub tells what the user of a token may do, but for fine-grained tokens not what the token itself may do. The page then says that write access is not confirmed. A new project uses the account that lists its repository.

A project that chose an account uses only its tokens, also where the GitHub App is installed. If they stop working, work on that project stops. It does not continue with the app or the default tokens. Without a publication token, its agents can only read. The tokens are stored in an owner-only file and are not part of backups. After a restore on another computer, add the accounts and choose their projects again before you start automation.

The page loads the pictures of the accounts from `avatars.githubusercontent.com`. Without access to it, it shows the first letter of the name.
