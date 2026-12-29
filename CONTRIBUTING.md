# Contributing

Bug reports, ideas and pull requests are welcome.

- **A question:** ask in [Discussions](https://github.com/feritzcan2/mergeyard/discussions).
- **A bug or an idea:** open an [issue](https://github.com/feritzcan2/mergeyard/issues/new/choose). Look at [When something goes wrong](docs/troubleshooting.md) first.
- **A vulnerability:** [report it privately](SECURITY.md).

## Before you write code

Open an issue before a larger change, a new step type or a new integration, so that we can agree on it first. Small fixes need none.

[CLAUDE.md](CLAUDE.md) holds the rules of this project, for people and for coding agents. The most important ones:

- MergeYard does not restrict what an agent may do inside its job. Safety comes from where the agent runs and which access it is given.
- The server and the app know nothing about the language, tools or services of one project.
- The server and connected computers run on macOS, Linux and Windows.
- Everything in the repository is written in English.

`AGENTS.md` has the same text for other coding agents. Change both together.

## Send a pull request

1. Set up the project as [Build and test](docs/development.md) describes.
2. Start your branch from `development` and open the pull request against it.
3. Run `pnpm check` and `pnpm test`. Add a test for changed behavior and update the documentation.
4. Say what changes for the user and how you tested it.

Checks for pull requests from outside start after a maintainer has approved them.

Contributions are licensed under the [Apache License 2.0](LICENSE), like the rest of MergeYard.
