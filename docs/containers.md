# Run jobs in containers

By default a job runs in a folder, with the account of the computer's user. In a container it does not see that computer's files, its Git sign-in or its Docker. The agent inside is the same, without permission prompts and with an open network.

- [Set it up](#set-it-up)
- [Install Docker](#install-docker)
- [Settings](#settings)
- [Docker inside a job](#docker-inside-a-job)
- [Keep build output between jobs](#keep-build-output-between-jobs)
- [Assistant goes on after the test](#assistant-goes-on-after-the-test)
- [Settings that do not work](#settings-that-do-not-work)
- [Allow only containers](#allow-only-containers)
- [What stays on the computer](#what-stays-on-the-computer)

## Set it up

1. [Install Docker](#install-docker) on the computer.
2. In the project's **Runtime → Computer**, choose **Containers** instead of **Directly on the computer**.
3. Follow the list below the choice. It shows what is left to do, and the next step has the button for it.
4. Choose **Start with Assistant**, which looks at what the project needs and suggests settings. To enter them yourself, open **Settings** instead.
5. Choose **Test and use** for the suggestion, or **Save and test** for your own settings. The first test takes a few minutes because it builds the image. Later jobs start in seconds.
6. If Claude or Codex is already signed in on the computer, MergeYard uses that subscription for managed agent steps automatically. The page says that the agent **uses this computer’s account**. If it cannot use that account, choose **Sign in**. All containers on the computer share this separate sign-in. You can finish browser sign-in, import a Claude subscription token, or import a Codex ChatGPT `auth.json`. See [the sign-in options](computers.md#install-and-sign-in-the-agent).

Automatic sharing passes only the current access token through the computer's existing connection to its container. The server does not receive it, and the computer's home and credential files are not mounted. Codex asks the native Codex program for refreshes, including when that program uses the system keyring; its refresh token stays on the computer. Claude uses an imported setup token or the current access token from its native credential store (Keychain on macOS, with a file fallback). If an ordinary Claude access token expires, use Claude on the computer to refresh it, or import a setup token for longer unattended runs. A long-running Claude turn can fail if its token expires; it is not replayed automatically.

An existing container sign-in or a project's explicit credential or different configuration folder takes precedence, even if expired. Automatic sharing applies to agents started by MergeYard. A command step that starts its own Claude or Codex process needs a separate container sign-in or imported credential. Sharing also works with **Only containers**; that choice restricts where work runs, while the connected user's agent subscription is still available to the jobs.

Imported credentials stay on the existing sign-in volume, including Codex's refreshed credentials. Removing or rebuilding a job container does not remove them. Importing in Runtime does not change the host computer's Claude or Codex login. This works with Linux Docker and with Docker Desktop's Linux containers on macOS and Windows. All containers on a computer share the Codex login; do not copy it to other computers that will also use it.

When nothing is left to do, the page says **Ready**. **Test again**, **Let Assistant check it** and **Settings** stay there.

While Assistant works, the page shows that with **Stop**, and nothing else can start it.

If Docker is missing or does not run, the page says so and the work waits. A job never falls back to a folder.

## Install Docker

| System  | What to install                                                                                                               |
| ------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Linux   | Docker Engine with Buildx. `./install.sh --docker` sets it up, see below                                                      |
| Mac     | Docker Desktop and the MergeYard app                                                                                          |
| Windows | [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/) with Linux containers, and the MergeYard app |

### Docker on Linux

`./install.sh` asks on a new computer whether to set Docker up. To do it later, add the option:

```sh
./install.sh --computer --docker
```

It uses `sudo` to run [Docker's own script](https://docs.docker.com/engine/install/ubuntu/#install-using-the-convenience-script) and adds the user of MergeYard to the group `docker`. A Docker that is already there stays as it is. If the script does not know your Linux, install Docker and Buildx from its packages and run the command again.

The group counts after a restart of the computer. The installer also names a command that does without one.

> [!WARNING]
> Whoever is in the group `docker` can do on the computer what root can do. Use such a computer for jobs only.

## Settings

| Setting                            | Meaning                                                                                                                                                           |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Image**                          | An image with the project's tools, based on Debian 12, Ubuntu 22.04 or later. Empty means a plain Ubuntu. A private registry needs `docker login` on the computer |
| **Extra packages**                 | Debian or Ubuntu packages that the image lacks, for example `python3 jq`. `name=version` asks for one version                                                     |
| **Setup script**                   | Bash commands for what packages do not have, such as one exact version of a tool. See [Setup script](#setup-script)                                               |
| **Memory** and **CPUs**            | The most that one job can use                                                                                                                                     |
| **Jobs can use Docker**            | Gives each job [a Docker of its own](#docker-inside-a-job). On by default                                                                                         |
| **Keep build output between jobs** | [Reuses build output](#keep-build-output-between-jobs)                                                                                                            |
| **Clean up by itself**             | [Deletes what no job uses any more](#what-stays-on-the-computer). On by default                                                                                   |

MergeYard adds Git, `gh`, Claude Code, Codex and Docker to the image and renews them once a week.

The page of a run shows its CPU, memory and the containers it started, for administrators.

### Setup script

The script runs as root while the image is built, after the extra packages, and again once a week. It has no access to the project's code or its variables.

- Install for all users, for example in `/usr/local`. The home folder is not part of the image.
- Do not write secrets into it. They would stay in the image.
- If a command fails, the test of the settings fails and shows the output.

### A Git server with a certificate of your company

A container knows only the public certificate authorities. If your Git server has a certificate of your own company, choose an **Image** that has the company's root certificate:

```dockerfile
FROM debian:12
RUN apt-get update && apt-get install -y ca-certificates
COPY --chmod=644 company.crt /usr/local/share/ca-certificates/company.crt
RUN update-ca-certificates
```

## Docker inside a job

Jobs can start containers themselves, for example databases for tests. This is on by default. Turn off **Jobs can use Docker** if a project does not need it. Each job gets its own Docker, so two jobs can use the same port, and what they leave behind goes away with them.

> [!WARNING]
> The container of the job is then privileged. Harmful code in it could take over the computer. On a Mac, it could take over Docker and the folders that Docker can open.

On Linux, install [Sysbox](https://github.com/nestybox/sysbox) to avoid this. MergeYard uses it by itself, and the containers are then not privileged. You can ask Assistant to install it. It shows its plan first and starts after you choose **Allow once**.

## Keep build output between jobs

This is off by default. When it is on, a job that ends with Yes or No leaves its build output to the next job of the same base branch. The container and the Git repository are still new.

> [!WARNING]
> Output of one pull request reaches the next. Do not use this where strangers can open pull requests.

- **Folders for each base branch** is how many jobs can use kept output at the same time. Further jobs start fresh. Each folder needs its own disk space.
- **Base branches** limits it to pull requests into certain branches, such as `main, release/*`.
- **Delete kept files** removes what is kept on this computer.
- After a technical error or a cancellation the output is discarded. Repositories with submodules always start fresh.

## Assistant goes on after the test

The test of the settings only shows that a job starts and finds Git and the agents. If you approved a suggestion of Assistant, it then builds the project and runs its tests with the new settings. If something is still missing, it suggests the next change.

## Settings that do not work

**Let Assistant solve it** next to the failed test reads its steps and suggests other settings. **Test and use** saves them once they pass. Until then, jobs go on with the earlier ones.

This also works when the container does not open at all, for example because of a wrong image name. Secrets, such as the password of a package feed, you always enter yourself.

If the test failed because of a problem of the computer that is gone now, for example because Docker did not run, the page says so. Choose **Test again**.

## Allow only containers

The owner of a computer can rule out folders. Choose **Only containers** under **Computers → Connect computer**, or add the option to the command:

```sh
mergeyard connect --only-containers https://mergeyard.example.com CODE owner/repo
```

The server cannot change this later. Privileged containers are refused too, unless you add `--allow-docker`. Without it, jobs there have no Docker of their own.

## What stays on the computer

Docker volumes keep the copy of the repository, the caches of build tools and the images that jobs pulled. This command lists them:

```sh
docker volume ls --filter label=mergeyard.owner
```

Once a day, MergeYard deletes from Docker:

- images of projects, kept build output and the files of the [Docker inside a job](#docker-inside-a-job), after no job has used them for 30 days
- the files of the Docker inside a job, once they have more than 20 GB and no job uses them

Later jobs download or build again what they need. The caches of build tools and the sign-in of the agents stay. MergeYard never touches containers, images or volumes of other programs, and it leaves Docker's build cache alone, because that is shared. To keep everything of a project, turn off **Clean up by itself** in its **Runtime**.

If you remove a volume while no job runs, the next job fills it again. The volume that ends in `sign-in` holds the sign-in of the agents.
