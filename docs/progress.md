# Mergeon delivery

| Stage | Status | Evidence required |
|---|---|---|
| 0 Reference | Review requested | Isolated legacy daemon, fake integrations and workflow observations |
| 1 Platform | In progress | Mac shell and service, Linux KVM preflight, provider boundary |
| 2 First trial | Planned | End-to-end local PR, Runs, Problems and session |
| 3 Publishing | Planned | Reconciliation, deduplication and crash recovery |
| 4A Runner | Planned | Real command execution and managed guest lifecycle |
| 4B Parallelism | Planned | Capacity and exclusive jobs, P16–19 |
| 5 Team workflows | Planned | Requests, notifications and role checks |
| 6 Migration | Planned | Dry run, idempotent import and cutover checks |
| 7 Distribution | Planned | DMG, Linux install and update tests |

## Reference observations

The legacy tests run only against a disposable checkout. Run `bash tests/baseline.sh PATH_TO_CHECKOUT` with Rust and Node 22. For the reference UI with dependencies installed, run `pnpm --filter @termloop/web exec vitest run test/{workflow,requests,runs-page,developers,project-settings,fixer}.test.tsx` from that checkout.

| Scenario | Legacy observation | Mergeon decision |
|---|---|---|
| P02 | A closed, unmerged fix waits for a person | Keep this pause and retry budget |
| P03 | Manual outside-action trials can publish | Intentional change. Manual trials never publish. A real send is a separate authorized operation. |
| P04 | Mention, clarification, approval and retry after an interrupted post | Keep one request per thread and one publication per decision |
| P06 | Manual trial is listed before launch. The first automatic run can count as a trial. | Keep the immediate row. Distinguish automatic runs from manual simulations. |
| P08 | Restricted identity cannot read server connections, administrator sees account | Check both HTTP roles against the same fake account |
| P09 | Restart after posting does not duplicate the thread response | Keep a durable effect identity and reconcile on restart |

The existing tests provide baseline evidence only. They are not passing results for the new implementation.

Reference 9a9cacd exported to an isolated directory and built from source. 5 Slack E2E cases, 110 focused core cases and 1 connection black-box check passed. The two ignored Slack cases are subprocess entrypoints. The current working copy also passed 108 UI tests across 6 suites.
