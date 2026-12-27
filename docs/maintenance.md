# Back up and restore

MergeYard keeps its data in one folder:

| System | Data                                      | Program                                                       |
| ------ | ----------------------------------------- | ------------------------------------------------------------- |
| Mac    | `~/Library/Application Support/MergeYard` | `/Applications/MergeYard.app/Contents/MacOS/mergeyard-engine` |
| Linux  | `~/.local/share/mergeyard`                | `~/.local/bin/mergeyard`                                      |

## Back up

Use the engine from the same release as the installation. On a Mac, set `engine` below to the program from the table. Use the service's data directory. If the installation sets `MERGEYARD_HOME`, set it to the same value in the terminal. First use **Stop after active jobs** in Health and wait for the service to exit. Maintenance takes the same exclusive lock as the service.

```sh
engine="$HOME/.local/bin/mergeyard"
backup="$HOME/mergeyard-$(date -u +%Y%m%dT%H%M%SZ).backup"
"$engine" diagnose
"$engine" backup "$backup"
if command -v shasum >/dev/null; then shasum -a 256 "$backup"; else sha256sum "$backup"; fi
```

## What a backup holds

Record the digest independently and verify it before restoring a trusted backup. Keep the backup private. It contains project settings, prompts, run output and Slack history in plain text. It also contains Assistant conversations, which a restore removes. The database copy includes committed changes in the write-ahead log. It excludes connection files, environment settings, the folders on connected computers and runtime binaries. Choose a new file outside the installation directory. Existing files are never overwritten.

## Restore

To verify recovery in a different, empty directory, keep the same shell and use a separate path. After an interrupted restore, inspect any partial staging files and retry in a fresh directory. Opening a database after a crash may create SQLite shared-memory files beside it.

```sh
recovery="$(mktemp -d "$HOME/mergeyard-recovery.XXXXXX")" &&
  MERGEYARD_HOME="$recovery" "$engine" restore "$backup" &&
  MERGEYARD_HOME="$recovery" "$engine" diagnose
```

Use `MERGEYARD_HOME="$recovery"` when starting the restored engine and pairing. A restored instance needs fresh pairing, connected computers and connection settings. Automation and Slack channels start disabled. Starting automation again starts a fresh scan. Review changes made during the outage separately. Incomplete runs are stopped. Review uncertain effects against GitHub or Slack before resuming automation. Ensure the original installation has stopped publishing for those projects. Keep the original data directory until recovery is verified.
