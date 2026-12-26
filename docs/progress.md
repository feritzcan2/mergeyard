# MergeYard delivery

| Stage | Status | Evidence required |
|---|---|---|
| 0 Reference | Reviewed, fixes verified | Isolated legacy daemon, fake integrations and workflow observations |
| 1 Platform | Reviewed, distribution pending | Mac shell and service, Linux KVM preflight, provider boundary |
| 2 First trial | Reviewed | End-to-end local PR, Runs, Problems and session |
| 3 Publishing | Reviewed | Reconciliation, deduplication and crash recovery |
| 4A Runner | Reviewed | Real command execution and managed guest lifecycle |
| 4B Parallelism | Review requested | Capacity and exclusive jobs, P16–19 |
| 5 Team workflows | In progress | Requests, notifications and role checks |
| 6 Migration | Planned | Dry run, idempotent import and cutover checks |
| 7 Distribution | Planned | DMG, Linux install and update tests |

## Reference observations

The legacy tests run only against a disposable checkout. Run `bash tests/baseline.sh PATH_TO_LEGACY_GIT_REPO` with Rust and Node 22. For the reference UI with dependencies installed, run `pnpm --filter @termloop/web exec vitest run test/{workflow,requests,runs-page,developers,project-settings,fixer}.test.tsx` from that checkout.

| Scenario | Legacy observation | MergeYard decision |
|---|---|---|
| P01 | No pinned observation for an in-flight workflow edit | New requirement, disabling a developer prevents future runs. The current version stays pinned. |
| P02 | A closed, unmerged fix waits for a person | Keep this pause and retry budget |
| P03 | Manual outside-action trials can publish | Intentional change. Manual trials never publish. A real send is a separate authorized operation. |
| P04 | Mention, clarification, approval and retry after an interrupted post | Keep one request per thread and one publication per decision |
| P05 | No pinned merge timer evidence | New test must keep one delayed retry across restart. |
| P06 | Manual trial is listed before launch. The first automatic run can count as a trial. | Keep the immediate row. The first automatic run advances the workflow and may publish under project permissions. A manual trial never advances or publishes. |
| P07 | No legacy feed credentials used | Deferred to real restore and Testcontainers in 4A. |
| P08 | Restricted identity cannot read server connections, administrator sees account | Check both HTTP roles against the same fake account |
| P09 | Restart after posting does not duplicate the thread response | Keep a durable effect identity and reconcile on restart |

The existing tests provide baseline evidence only. They are not passing results for the new implementation.

2026-12-26. Reference 9a9cacdf09983d7e58d5b47e525a0a26ceea7e84 exported to an isolated directory and built from source. 5 Slack E2E cases, 110 focused core cases and 1 connection black-box check passed. The two ignored Slack cases are subprocess entrypoints. The current working copy separately passed 108 UI tests across 6 suites.

Only P08 uses an independent client. The internal Rust and UI tests do not run against MergeYard. Reference case names for comparison are a_fix_closed_unmerged_is_left_to_a_person (zero merges), a_trial_by_hand_acts_once_for_real_and_follows_no_answer (one legacy send versus zero for MergeYard), a_mention_becomes_an_approved_definition (one request), manual_trial_is_listed_before_launch_and_replaced_in_place (one row), and a_crash_after_posting_does_not_post_twice (one Slack post). GitHub reconciliation, deep links and live revocation need separate acceptance tests.

Fable review 0 addressed. The script exports the fixed commit, turns fixture skips into failures, requires both nonzero counts and probes valid, forbidden and invalid credentials.

Stage 1. Apple Development signed a local debug app. tests/mac-smoke.sh probed /health before and after the shell exited. tests/guest.sh verified Ubuntu 24.04.5 aarch64, cgroup v2 and no host mounts on macOS VZ. tests/service.test.mjs checked one-time pairing, logout and Origin. Linux KVM still needs a compatible host. No provider CLI is launched. The initial model adapter will use a direct API. The current child process prototype will need lifecycle management for packaging. Distribution identity and notarization are unverified.

Review 1. Stable port file, socket version check, fresh pairing code on page load, Fetch Metadata check and more HTTP negatives. Explicit reconnect on session expiry. The Mac lifecycle proof is SIGTERM only.

Stage 2. pnpm check, pnpm test and node --test tests/browser.mjs pass. Real Chrome with a disposable server, mock GitHub and mock Messages API exercised pairing, blocked review, Problems and successful retry. No live PR data was sent. Events invalidate and refresh a full snapshot.

Review 2. Cancellation drops pending review futures. Partial patches are labeled, specific GitHub HTTP and model truncation errors added. Problems are scoped to a PR. Database version is checked. Remote model text cannot request GitHub approval. Manual trials cannot create an effect.

Stage 3. tests/publication.test.mjs passes with a disposable GitHub double. It seeds the initial head, checks a COMMENT bound to the second head, crashes the service while the response is missing and reconciles exactly one review. Cancellation and a changing head do not post. Only opt-in projects are polled. No live integrations used.

Review 3. Authorized retry and confirmation decisions are recorded. Added no-post watch, cancellation, fork, stale head, initial seed and missing receipt tests. A policy change supersedes queued and active automatic reviews.

Stage 4A. The signed, packaged Lima binary booted the local VZ probe. On Ubuntu ARM64 the test installed SDK 10.0.302 and Docker. A local fixture authenticated the scoped feed relay, followed by a selected Nucleus test project at cb626e35dd. All 10 ApiKey tests passed using five package requests served by the local cache fixture and a snapshot with GitVersionEnabled=false. This does not verify Azure credentials, Linux KVM or the complete solution. Cold restore exposed insufficient tmpfs space and missing version metadata. Use disk-backed private temporary directories and require TRX evidence. Nucleus trial command is MERGEYARD_SAMPLE_REPO=/path/to/project node --test tests/runner.mjs after preparing the isolated probe with bash tests/guest.sh.

Review 4A and stage 4B. Jobs now have transactional reservations and isolated systemd units. The first run measures memory. A project can use up to three normal slots, subject to the budget and user cap. Setup and explicitly trusted Docker jobs run alone. On restart an interrupted VM is quarantined. No bulk deletion of Docker resources. VM cleanup waits for the Testcontainers reaper, then checks for residual containers, volumes and networks.

Verified on a 4 vCPU, 8 GiB VZ probe with MERGEYARD_PARALLEL=1 node --test tests/runner.mjs. Three runs reached the restore stage concurrently, cancellation of one left two successful runs, and the VM stopped. MERGEYARD_TEST_DOCKER=1 node --test tests/runner.mjs passed with a real Alpine container and 2 xUnit tests. Full P16–19 isolation and resource stress coverage is pending.
