# Back up and restore

MergeYard keeps its data in one folder:

| System  | Data                                      | Program                                                       |
| ------- | ----------------------------------------- | ------------------------------------------------------------- |
| Mac     | `~/Library/Application Support/MergeYard` | `/Applications/MergeYard.app/Contents/MacOS/mergeyard-engine` |
| Linux   | `~/.local/share/mergeyard`                | `~/.local/bin/mergeyard`                                      |
| Windows | `%LOCALAPPDATA%\MergeYard`                | `%LOCALAPPDATA%\Programs\MergeYard\mergeyard.exe`             |

If the installation sets `MERGEYARD_HOME`, its data is there instead. Set it to the same value in the terminal before you run the commands below.

## Back up

1. Stop MergeYard. Choose **Stop after active jobs** in Health, or on Windows **Quit MergeYard** in the menu of the notification area. Both let running jobs finish.
2. Run the commands for your system. They fail with “MergeYard is already running” until it has ended.
3. Keep the backup private, and keep its checksum somewhere else.

On Linux and on a Mac, where `engine` is the program from the table:

```sh
engine="$HOME/.local/bin/mergeyard"
backup="$HOME/mergeyard-$(date -u +%Y%m%dT%H%M%SZ).backup"
"$engine" diagnose
"$engine" backup "$backup"
if command -v shasum >/dev/null; then shasum -a 256 "$backup"; else sha256sum "$backup"; fi
```

On Windows, in PowerShell:

```powershell
$engine = "$env:LOCALAPPDATA\Programs\MergeYard\mergeyard.exe"
$backup = "$HOME\mergeyard-$(Get-Date -Format yyyyMMddTHHmmss).backup"
& $engine diagnose
& $engine backup $backup
Get-FileHash $backup
```

Choose a new file outside the data folder. Existing files are never overwritten.

## What a backup holds

| In the backup, as plain text                     | Not in the backup                                         |
| ------------------------------------------------ | --------------------------------------------------------- |
| Project settings and prompts                     | GitHub, Slack and Jira credentials, variables of projects |
| Run output and Slack history                     | Environment settings                                      |
| Assistant conversations, which a restore removes | The folders on connected computers and the programs       |

## Restore

A restore needs an empty folder. Check the checksum of the backup first. Then use the same terminal, or set `engine` and `backup` again.

On Linux and on a Mac:

```sh
recovery="$(mktemp -d "$HOME/mergeyard-recovery.XXXXXX")" &&
  MERGEYARD_HOME="$recovery" "$engine" restore "$backup" &&
  MERGEYARD_HOME="$recovery" "$engine" diagnose
```

On Windows, in PowerShell:

```powershell
$env:MERGEYARD_HOME = "$HOME\mergeyard-recovery"
& $engine restore $backup
& $engine diagnose
```

If a restore was interrupted, start again with a new folder.

Before you use the restored server:

1. Make sure that the original one has stopped. Otherwise both do the same work.
2. Start the engine with `serve` and the same `MERGEYARD_HOME`. Then run it with `pair` in another terminal, with the same value, for a new sign-in code.
3. Connect GitHub, Slack, Jira and the computers again.
4. Check on GitHub and in Slack what incomplete runs already did. The restore stops these runs.
5. Start automation and the Slack channels again. Both are off after a restore, and automation begins with a fresh scan.

Keep the original data folder until everything works.
