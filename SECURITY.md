# Security

## Report a vulnerability

Report it privately with [Report a vulnerability](https://github.com/feritzcan2/mergeyard/security/advisories/new) on GitHub. Do not open a public issue or discussion for it.

Say which version you use, where the server and the jobs run, how to reproduce the problem and what an attacker gains. Remove tokens, private code and personal data from logs and screenshots.

Only the [latest release](https://github.com/feritzcan2/mergeyard/releases/latest) gets fixes. Check first that the problem still exists there.

## What is intended

Agents run without permission prompts and with everything that the account, container or machine they run in can reach. So can the code of a pull request during a test. This is a product decision and not a vulnerability by itself. [Agents have full access](docs/computers.md#agents-have-full-access) explains it, and [containers](docs/containers.md) limit the reach.

Please do report a way around the limits that MergeYard does promise. Examples:

- somebody uses the server or reads its data without being signed in
- a pull request from a fork runs a job
- a computer runs a job for a project that is not named on it
- a job in a container reaches the computer's files or its Docker
- a job gets a GitHub credential for another repository, or one that can write although the job must not publish
- an update installs a package that is not from the release
