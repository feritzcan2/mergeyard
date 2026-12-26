# MergeYard delivery

| Stage | Status | Evidence required |
|---|---|---|
| 0 Reference | Reviewed, fixes verified | Isolated legacy daemon, fake integrations and workflow observations |
| 1 Platform | Reviewed, distribution pending | Mac shell and service, Linux KVM preflight, provider boundary |
| 2 First trial | Reviewed | End-to-end local PR, Runs, Problems and session |
| 3 Publishing | Reviewed | Reconciliation, deduplication and crash recovery |
| 4A Runner | Reviewed | Real command execution and managed guest lifecycle |
| 4B Parallelism | Mac VZ and ARM64 Linux KVM tested | Per-step capacity, cancellation, exclusivity and restart. Same-target contention tested against a local GitHub fixture |
| 5 Team workflows | Reviewed through 5M, live checks pending | Requests, notifications and role checks |
| 6 Clean start | Reviewed | Empty state, initial scan, failed page, restart and re-enable |
| 7 Distribution | Local previews tested | Apple Silicon DMG, Ubuntu ARM64 service, emulated x86_64 service and offline restore. Full-size ARM64 KVM trial passed. x86_64 KVM and notarization pending |
| P20 Execution providers | Implemented and reviewed | Real VZ and fake provider. Only Lima is selectable |
| P21 Workflow model | A–D reviewed | Identity, live propagation and draft revocation verified in Chrome and a Mac test window. Inputs, first results, waits and shared changes covered separately |
| P22 Project assistant | A–D reviewed | Project and library changes tested in Chrome, a Mac test window and the API with local providers. P24 adds workspace scope |
| P23 Subscription sign-in | Sign-in, chat, source choice and isolated read-only trials tested with CLI fixtures | Real accounts and provider-specific usage checks are pending. The Linux service and HTTPS team server have no personal sign-in routes |
| P24 Conversational workflows | Browser and engine verified, live provider pending | Draft revisions, decisions, independent merge triggers and controlled actions. Real model interpretation is tracked with P23. |

## Reference observations

The legacy tests run only against a disposable checkout. Run `bash tests/baseline.sh PATH_TO_LEGACY_GIT_REPO` with Rust and Node 22. For the reference UI with dependencies installed, run `pnpm --filter @termloop/web exec vitest run test/{workflow,requests,runs-page,developers,project-settings,fixer}.test.tsx` from that checkout.

| Scenario | Legacy observation | MergeYard decision |
|---|---|---|
| P01 | No pinned observation for an in-flight workflow edit | New requirement, disabling a developer prevents future runs. The current version stays pinned. |
| P02 | A closed, unmerged fix waits for a person | Keep this pause and retry budget |
| P03 | Manual outside-action trials can publish | Intentional change. Manual trials never publish. A real send is a separate authorized operation. |
| P04 | Mention, clarification, approval and retry after an interrupted post | Keep one request per thread and one publication per decision |
| P05 | No pinned merge timer evidence | New test must keep one delayed retry across restart. |
| P06 | Manual trial is listed before launch. The first automatic run can count as a trial. | Show the run immediately. Hold the first automatic result for each new setting until explicit approval. A manual trial never advances or publishes. |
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

### 4B follow-up and 5A · device access and developer scope

Fable reviewed 4B and 5A read-only. The runner now checks the systemd result for OOM, splits the Docker budget between the command and containers, compares Docker resources before and after the job, and quarantines unverified shutdowns. A rebuild requires another successful stop. The retired VM is listed in Projects and its disk is retained. Insufficient host RAM blocks the job without changing runner state. Queued setup cannot bypass quarantine.

Docker is restricted to explicitly trusted projects and commits. A Docker job effectively has root inside the guest. The slice and network rules limit accidental interference. Malicious Docker code may still reach host loopback services and the LAN or modify persistent tools. No automatic disk deletion.

P08 uses SQLite for hashed one-time viewer codes (24 hours), devices, and revocation. Viewer sessions last 30 days and admin sessions last 12 hours. Viewer responses allow only cursor, projects, runs, problems and me. P01 adds project registration, versioned developer exclusions and a pinned revision on automatic reviews. Disabling publication remains a separate safety control.

Evidence on macOS: pnpm check, pnpm test, node --test tests/browser.mjs (admin and viewer browser contexts), and MERGEYARD_TEST_DOCKER=1 node --test tests/runner.mjs (2 passing .NET tests on VZ). tests/recovery.test.mjs starts and kills a real engine against a temporary database with synthetic reservations and a simulated Lima executable. This does not establish real VM crash recovery. P16–19 stress, fixed ports, disk pressure and Linux checks remain open. No live pilot changes.

### 5B–5C · user-defined workflows

There is no built-in PR review → test edge. An administrator selects a starting step, assigns the step name, action and parameters, and chooses a destination or End for each answer. Automatic execution requires a saved workflow and separate project opt-in. The initial trigger is a new same-repository PR head. Profile actions currently include diff assessment, guest commands, .NET tests and administrator decisions. Each publication step also needs project-level permission. No automated Docker access. A trusted branch can execute code in the VM with network access and .NET can use the configured private feed. Review this trust boundary before enabling automation. Trial runs do not advance or create publication effects. Custom command trials use PrivateNetwork, and receive no private feed.

Fable reviewed 5B and 5C read-only. The runner now uses the main process exit status for decisions. Custom scripts use 0 for Yes, 10 for No, and other exits for technical errors. The service timeout for remaining processes is five seconds. Compiler diagnostics and failed tests yield No. Restore or transport failures block the step. Automatic jobs interrupted during execution can be resumed against their original policy. A new PR head invalidates older pending approvals. An admin response checks the pinned revision and records the device ID. A workflow can contain up to 32 reachable steps and must be acyclic.

Evidence on macOS, using a local GitHub and model fixture:
- pnpm check, pnpm test. tests/workflow.test.mjs covers both answers, invalid graphs, edits during a run, stale approvals, duplicate submissions, missing runner and single-step trials.
- node --test tests/browser.mjs tests/tabs.mjs. Chrome saved and reopened a tests-first graph. Eight tabs used one event stream and recovered after the leader closed and the engine restarted.
- MERGEYARD_WORKFLOW=1 MERGEYARD_SAMPLE_REPO="$PWD/../Nucleus" node --test tests/runner.mjs. Nucleus cb626e35dd, ApiKey project, 10 passing tests. NuGet private packages served from the local fixture. No live PR writes.
- MERGEYARD_WORKFLOW=broken node --test tests/runner.mjs. Real compiler failure followed the configured No edge to a human decision.
- MERGEYARD_WORKFLOW=custom node --test tests/runner.mjs. Real VM, two operator commands, Yes then No. A background process printed a false Yes, the test asserted its presence and verified the No branch still won.

Open work includes live provider and Linux testing, Write and bounded fix/recheck, Slack, post-merge triggers, transfer and packaging. These samples do not establish full parity.

### 5D · connections

Server administrators can save a GitHub read token, a separate publication token, the Anthropic key and model ID from Connections. Environment overrides remain read-only. Secrets are stored unencrypted in 0600 files under the 0700 application home. They must be protected in backups. Connection changes log the device, field name, operation and timestamp only. Fable identified a duplicate-publication risk when changing GitHub accounts. The effect now stores the sender identity in the transaction entering Sending. The lost-response test rotates the account before restart and verifies that the first publication is recognized. tests/connections.test.mjs checks restart, file permissions, no credential values in snapshots and read-only GitHub usage. No production tokens used.

### 5E · Write drafts

A workflow author selects an existing source path and instructions. Write requests one exact replacement from the model. A network-isolated VM unit applies it to the pinned archive. Later command steps replay the ordered draft on a fresh checkout of that revision. Administrators can inspect the before/after text in Runs, including at the approval step. Viewers cannot fetch it. This stage never publishes code.

Fable reviewed the backend and guest script. Based on that review Read and Write now share JSON fence handling and draft application tolerates uniform CRLF/LF differences. The real VM sample (MERGEYARD_WORKFLOW=write node --test tests/runner.mjs) fixed a deliberately invalid C# file and the next step compiled it and passed one test. GitHub and model responses were fixtures. Both draft endpoints returned the same replacement and there were zero external writes. pnpm check, pnpm test, browser and eight-tab tests passed. Live model responses, remote publication and bounded rechecks are separate gates.

### 5F · Bounded No detour

The editor allows one optional retry path per workflow. The author chooses its start, the return path, the limit (1–3) and the exhausted No route. Ordinary cycles and publishing inside the loop are rejected. The count comes from the current run's persisted ancestors. Fable reviewed the backend. The limit applies to a chain only. Before enabling remote code publication, prevent self-triggered chains and enforce a PR-wide limit.

- pnpm check and pnpm test passed. The exhausted two-retry chain follows A → B → A → B → A → C. Another chain survives a SIGKILL at its second approval and stops at the original limit with a visible result.
- node --test tests/browser.mjs saved a Write path and a two-retry route, reloaded and verified both in Chrome.
- MERGEYARD_WORKFLOW=retry node --test tests/runner.mjs passed in a real VM. Two compile failures, two successive edits to one file and a passing test, one SHA, zero GitHub writes. The model and GitHub used local fixtures.
- After Fable's review PR reads retry temporary failures twice. MERGEYARD_WORKFLOW=stale node --test tests/runner.mjs passed in the VM with a simulated 503 after download, then a different head. The old run became Superseded with no child.

### 5G · Administrator-approved draft PRs

An optional terminal step can follow the Yes edge of a VM command or .NET check. The author connects the steps. A draft, an enabled project publication policy and explicit administrator approval are required. The server verifies the approved draft digest, source file fingerprints and Git tree modes, creates a commit based on the pinned head, creates a new unique ref and requests a draft PR targeting the source branch. Existing refs are never updated. Generated heads, branches and PRs are excluded from polling. Each original PR allows three proposals and each head at most one. A push can start repository CI. Admins must review the changes and repository permissions.

Fable reviewed 5G. Recovery now includes a human-authorized retry, lookup of closed and open PRs, and an option to abandon tracking. A missing ref can be created again using its reserved name and recorded commit. Ambiguous results never cause an automatic second PR creation. Concurrent third-party changes between the last check and PR creation are still possible. No live GitHub write or CI has been performed.

- pnpm check, pnpm test (5 Rust, 11 service tests), browser and tabs passed. Chrome saved and reopened the final approval step.
- MERGEYARD_WORKFLOW=proposal node --test tests/runner.mjs passed in a real Lima VM with local model, feed and GitHub fixtures. Two incremental fixes, a passing test, explicit approval, simulated response loss, one draft PR and no self-trigger.
- tests/proposal.test.mjs seeds the persisted phases Pending, Ref and Pull, kills the engine during recovery and resumes the same operation. It also checks read-only lookup after an uncertain delivery and rejection of altered draft data. The graph rejects initial, read-only and No-edge publication.

### 5H · Slack request intake

Administrators can configure app and bot tokens in Connections and bind a Slack workspace and channel to a project in Requests. Explicit requester and approver lists, the thread and the instructions at intake bound the request. Authorized users can start a request with an app mention. Replies from its author and listed approvers are retained. The transport acknowledges events after the SQLite transaction. Slack content stays out of viewer snapshots. Attachments are ignored, including when a file_share message contains text. Only its text is handled.

Fable identified offline message loss. The engine now checks history and active threads after reconnect and periodically, starting at channel configuration or the last completed checkpoint. History is best effort. Missing scopes, incomplete pages or rate limits keep the checkpoint and surface a Problem. A mention inside an unrelated old thread can be missed if Slack never delivered it. Linked channels and users are checked against the configured bot. Membership is never changed automatically. Offline configuration can be saved before credentials exist. Slack account access was not exercised against a real workspace.

pnpm check, pnpm test (5 Rust, 12 service tests), browser and tabs passed. The local HTTP and WebSocket fixture checked wrong workspace, deleted user, missing membership, dropped guests, restart, duplicate messages, missed mention and missed thread reply. Chrome checked channel configuration, offline Problem, pause and viewer access. Agent answers and interactive approval are separate work.

### 5I · Clarification and approval

Replying in Slack is a separate channel opt-in, off by default and limited to new requests. An operator's instructions guide questions and definitions. The model cannot approve. A button is bound to the workspace, channel, thread, message, marker, revision and current list of approvers. A person explicitly included in both lists may approve their own request. Authorized messages invalidate earlier buttons. Decisions are recorded before the bot replaces buttons with status text. Invalid clicks have no effect and currently get no private explanation.

Fable reviewed 5I. Delivery reconciliation now searches all pages for the original bot and marker. Incomplete evidence permits lookup only. A complete search with no match permits an administrator to authorize another search and resend, recorded with device and revision. Slack history cannot prove that a deleted or delayed reply never arrived. Recovery scans page cursors until exhausted, flags incomplete reads, and excludes threads idle for 14 days from periodic backfill. Live authorized replies can still reactivate them. No public webhook or real Slack post was used.

pnpm check, pnpm test (5 Rust and 13 service tests), browser and tabs passed. tests/request.test.mjs used local HTTP and WebSocket fixtures to kill the service after Slack received a question, find it beyond page one, receive clarification, reject stale and unauthorized actions, request changes, approve a revision, update displayed decisions, and exercise ambiguous delivery, explicit retry and version mismatch.

### 5J · Merge triggers and scheduled checks

P05 adds a second optional workflow entry for new merges into an operator-selected branch. It uses the merge commit, excludes forks and self-generated changes, and disallows publishing reviews or proposals on that route. GitHub deployment and New Relic checks can be connected to either entry. Deployment checks require the exact SHA on the latest matching deployment; a later batch deployment is insufficient. New Relic accepts one numeric result, positive for Yes. Users choose the check interval and deadline. Disabling automation explicitly cancels pending work.

Fable reviewed 5J. Fixed transient service errors, null results, restart recovery, inactive deployments with previous success, and retaining the original merge workflow through edits and publishing-mode changes. New work uses a 10-minute overlap after successful polling and relies on a reasonably accurate host clock. A scan over 2,000 records reports a sync failure rather than advancing its cursor. Tests use controlled HTTP fixtures, isolated SQLite clocks for due times, and a real service restart. No live GitHub deployment or New Relic account was queried. Browser tests saved and reopened both entries, deployment and NRQL settings. The expanded P05 test covers one-shot trial isolation, policy and graph edits, deadline preservation through SIGKILL, missing credentials and both routes.

### 5K · Slack notification to a linked PR author

P03 adds an optional terminal notification, routable by the operator. Projects links the numeric GitHub account to an active Slack workspace member. The operator verifies ownership. The message includes only repository, PR number and administrator text. Trials and publication-disabled projects only preview. A repository PR can reserve up to three notifications across pushes. Unlinked authors are skipped, with one problem per human login. Changing a mapping applies to future sends.

Fable reviewed 5K. Before sending, the bot opens its DM, checks the account, rechecks PR and policy, and records the recipient, bot, channel and unique block marker. Recognized definitive Slack rejections can be retried. Ambiguous responses, including unknown Slack errors, require a decision. A complete bot history search without the marker enables an explicit resend with another check. Removed messages, retention and late delivery can still cause duplicates on manual resend. A partial lookup never enables a new resend. Admin can also confirm or close. Status updates already emit events through the runs trigger.

pnpm check, 5 Rust tests, 15 service tests and both Chrome tests passed. Local P03 HTTP fixtures verify a configured review → human decision → DM, preview, account reuse, rejection, process kill, pagination, missing delivery, explicit retry with the same marker and the PR cap. No live Slack message sent.

### 5L · Manual PR work and step helper

P06 adds administrator-only PR questions and help with a saved workflow step. Both are immediately persisted, cancellable, idempotent and read-only. The helper sends a copy of the selected step (including configured commands) to the model after showing a warning. It does not retrieve PR data or apply changes. The manual PR job reads the diff and has no test or publication permissions. A manual retry uses the current PR head. Viewer snapshots exclude these assignments before limiting the list to 200 runs.

Fable reviewed 5L. Standalone explanations have a 4,000-token allowance and show partial responses with a warning. Workflow decisions still require a complete result. Tested cancellation, request key conflicts, separate problem records, SIGKILL and explicit retry, truncated responses and saved step versions. pnpm check, 5 Rust tests, 16 local service tests and both Chrome tests passed. Browser coverage includes both entry points and viewer exclusion.

### 5M · Agent library, health and screen links

Reusable settings for Read, Write, .NET and custom commands are versioned. Workflow steps copy the configuration and retain a display-only source name and version. Profile saves discard publication and graph edges. Prior workflows remain unchanged. As for an ordinary step, activating automation permits execution without a required manual trial. Profiles and server status are admin-only. Health reports the last successful GitHub poll, host resources, VM capacity, free space on the data volume, runner states, scheduled, blocked and uncertain work, and Slack status.

Fable reviewed 5M. The original route.ts at 9a9cacd used project/kind/run tuples. New links use #/runs/local/<id> to prevent ambiguous numeric links from resolving by accident. Screen aliases and repository-based navigation work. Legacy record links remain unresolved by design. Old settings and identities are not copied. Local run links currently cover the recent snapshot. pnpm check, 5 Rust tests, 18 service and route tests and two Chrome tests passed.

### 6 — Temiz başlangıç (6A kararını değiştirir)

Kullanıcı veri aktarımını iptal etti. Eski veriyi okuyan CLI komutu ve prova kaldırıldı. Eski uygulamanın verisine ve servisine dokunulmaz. Her kurulum kendi projelerini ve izinlerini yönetir. P14 boş kurulum ve başlangıç taraması, P15 bağımsız Linux kurulumu olarak güncellendi. pnpm check ve pnpm test geçti (5 Rust, 18 Node). P14 sahte GitHub ile doğrulandı.

Fable reviewed the clean-start change. The dashboard warns about shared Slack apps and duplicate PR publication. P14 now exercises a failed second page, startup after seeding, and a commit arriving while monitoring was disabled.

### 7A–C · Local distribution previews and orderly shutdown

- Mac Apple Silicon. Apple Development signed DMG mounted and verified. Release smoke in a separate home checked the engine before and after sending SIGTERM to the shell. Packaged Lima 2.3.0 with Homebrew excluded from PATH started and stopped a fresh Ubuntu 24.04 ARM VM with no host mounts. Guest image came from the local Lima download cache. No Developer ID notarization or second Mac validation.
- Linux. Zig cross-build for glibc 2.35 on x86_64 and aarch64. Ubuntu ARM64 guest on VZ verified user systemd install, pairing, blank snapshot, project creation, persistence, installation over a running service without PID change, and clean shutdown. No KVM or x86_64 execution evidence. Linux VM jobs remain unverified.
- Fable reviewed 7A, 7B and 7C separately. Added guest agent, per-build engine and Lima copy, version notice, shutdown warning, and admin cancellation and pairing during shutdown. Health stops new work and joins workers. Active machines already call stop when the last reservation finishes. Service uses mixed termination with SIGUSR1 and a 75-minute timeout. A completed shutdown needs an explicit restart. No undo after drain starts. Previous Mac runtimes remain on disk.
- Local tests passed with 5 Rust tests and 18 service and route tests, including drain during a manual assignment. Chrome trial and eight-tab tests also passed. Open work includes full Nucleus load and live provider tests, Linux KVM, Mac notarization and the remaining acceptance checks.

### P07 ve P16–19 · Lima ayrımı öncesi
Nucleus cb626e35dd ApiKey.Tests, gerçek VZ Ubuntu VM, taklit GitHub ve yerel özel paket kaynağı ile ölçüldü. Üç ayrı iş seri 217,97 sn, paralel 114,48 sn sürdü. Her grupta 30 test geçti, 15 paket önbellekten doğrulandı. Paralel üç birim aynı anda görüldü. Bu sonuç tam çözümü veya canlı Azure kaynağını kapsamıyor.
Fable incelemesi sonrası 304 uyuşmazlığı koşulsuz tek okumaya dönüyor. Bellek misafir biriminin dışından ölçülüyor, CPU ortak dilimde sınırlı. Eski ölçüm bir kez sıfırlanıyor. Geçici host sorunu kuyruğu koruyor ve tek Problem açıyor.
pnpm test geçti. tests/slots.mjs gerçek VM'de 68 sn içinde ayrı kullanıcılar ve çalışma dizinlerini, münhasır işler için beklemeyi, iki aktif iş sırasında motor kesintisini ve yeniden başlatma sonrası yeni işi doğruladı.

### P20 · Makine sağlayıcısı ve ortak Linux yürütmesi
Fable ile tasarım görüşmesinden sonra yönetici ve makine sınırı ayrıldı. Yönetici SQLite rezervasyonu, yetki ve SHA kontrolü, iptal ve karantinayı tutar. Lima düşük seviyede başlatma, durdurma, komut ve ters tünel sağlar. Linux birimi ve temizlik kuralları ortaktır. Repo ve sağlayıcı anahtarları makine arayüzüne verilmez. Tek etkin yöntem Lima. Kalıcı sağlayıcı seçimi ve emekli makine eşlemesi ikinci üretim yöntemi öncesinde gereklidir.
Sahte makineyle kurulum, iptal sonrası temizlik, temizlik hatası ve çökme sonrası karantina testleri geçti. 10 Rust, 18 servis/rota ve 2 tarayıcı testi geçti. Aynı slots.mjs gerçek VM testinde 68,39 sn, CPU tavanını sağlayıcıdan aldıktan sonra 69,64 sn. Nucleus ApiKey.Tests 10/10, VM içindeki Testcontainers örneği 2/2 geçti. Bu sonuncusu bağımsız Docker runner desteği anlamına gelmez.

### Mac ve web ortak kabuk
Tasarım Fable oturumu 35bc02ed-5163-47ce-a12d-a77d0077d871 ile grafit tema, gruplu sidebar ve araç çubuğu. Projelerde runner ve otomasyon ayrı satırlarda. Coming next grubunda dört seçenek pasif, klavye ile de Lima değişmiyor. Chrome'da 1280, 720 ve 390 piksel proje ekranları kontrol edildi. Native paket doğrulaması sonraki derlemede.

### P21 · Hedef kapsamı
Mimari Fable 6edd9c60-43ef-408f-b410-a45454e91c65 ile görüşüldü. P20 sınırı uygun bulundu. İkinci üretim yöntemi öncesi sağlayıcı ve emekli makine kimliği, listeleme, açık silme ve konum ayarları gerekir. P21A–D uygulaması ve kabul kanıtları açık. Kararlar docs/workflow.tr.md içinde.

### P21A ve editör
Agent kimliği ile StepKind ayrıldı. Kimlik oluşturma, eşzamanlı düzenleme, silip aynı adla tekrar açma, geçersiz yol ve viewer reddi testleri geçti. Fable ef6a5734-c11e-4a45-b07a-e9fcbe0081a0 ortak güncelleme öncesi tek deneme ve kapsam özeti önerdi. Dağıtım politika ayarını değiştirmemeli.
Tasarım Fable oturumu yeni adım listesi ve sağ ayar panelini uyguladı. Güncellenmiş Chrome senaryosu tetikleyici, adım seçimi, Yes/No, retry, kaydetme ve tekrar açmayı geçti. Paket 7025dda kabuk sürümünde kaldı.

### P21B · Ortak tanımlara canlı bağlantı
Fable 42e6e45e-d4ad-485e-9a5d-18f5e2970541. Agent ve kayıtlı adım güncellemesi bağlı projelerin yeni sürümlerini aynı işlemde üretir. Mevcut işler ve yönlendirme korunur. Kullanılan kayıt silinemez. Eski bağlantısız kopyalar olduğu gibi kalır. Yeni kayıtlı adımlar bağlıdır, yerel kopyaya çevrilebilir.
İnceleme sonrası proje yolları yerel kaldı. Model değişiminde sağlayıcı erişimi denetleniyor. İlk kayıt için doğrulama ve gerçek provider denemesi açık. Taslak oluşturmadan, uygulamadan ve yayınlamadan önce güncel Agent yetkisi aranır. İki proje, değişirken çalışan deneme, yanlış model, geçersiz yol, yerel .csproj ve yetki iptali testleri geçti. Chrome'da aynı Agent iki adımda seçildi ve kaydedildi. Son tam kontrolde pnpm check, 10 Rust, 20 servis ve 2 Chrome testi geçti. Sonradan eklenen Rust ve yol testleri ayrıca geçti.
Kalanlarda ortak değişiklik denemesi ve etki özeti, ayrıntılı kayıt hatası, geri alma, proje izinleri, seçili girdiler ve P22 bulunuyor. Son oluşturulan DMG 7025dda sürümündedir.

### P21C · Seçili sonuçlar
Fable 90238a25-fa0c-450a-9a14-09e6cb8bff57. Her yolda çalışmış en fazla sekiz kaynağın aynı repo, PR, SHA ve workflow zincirindeki en yakın sonucunu alıyoruz. Varsayılan seçim boş. Log maskelemesi kayıtlı değerler ve bilinen kalıplar içindir, kesin bir sır filtresi sağlamaz. Sonuç metni 5000 baytı aşınca başlangıç ve sondaki hata özeti korunur. Yeniden denenen taslakta girdi yoksa uyarı görünür. Bağımsız denemelerin sonucunda seçili girdilerin eksik olduğu belirtilir.
İlk kontrolde 12 Rust, 21 servis ve 2 Chrome testi geçti. İnceleme sonrası uzun logun sonu, UTF-8 sınırı, maskeleme, bağımsız trial uyarısı ve ikinci turda en yakın sonucun kullanılması ayrıca doğrulandı.

### P21C · Proje taslak kapsamı
Proje ayarı desteklenen dosyalar, seçili dizinler veya salt okunur olarak kaydedilir. Mevcut projelerde ek kısıt yoktur. Agent ve proje kapsamı birlikte uygulanır. Acil iptal eski zincirleri de taslak oluşturma, VM'de uygulama ve yayın aşamalarında durdurur. İzin kaydı otomasyon politikasına dokunmaz. Kaydedilmiş adımdaki yerel dosya ve test hedefi düzenlemesi bağı koparmaz.
pnpm check, Rust güncel izin testi, dört Agent/kütüphane testi, iki servis testi ve Chrome projesinde izin değişikliği ile yasaklı hedef uyarısı geçti. Fable incelemesi d574ec01-d173-4979-b533-3e31ae6c2efb istendi.

Fable d574ec01-d173-4979-b533-3e31ae6c2efb sonrası yeni projelerde taslak kapalı. Eski MergeYard ayarı korunur. İzin iptalinde etkilenen adımları kaydetmeden önce gösteriyoruz. Tek proje sorunu açılır. Gruplama, sonraki üç trial'ın VM başlamadan reddi ve ayar geri açıldığında sorunun kapanması geçti. Fable'ın her yazımda izin kontrolü önerisi zaten Proposal::post ve current üzerinden enabled yolunda uygulanıyordu. Onay anına da eklendi.

### P21C · Görev ve başarı ölçütü
Yeni AI adımları bir Agent seçer. İlk model kaydında ve değişiminde sağlayıcı erişimi kontrol edilir. Önizleme ve çalışma aynı hazırlayıcıyı kullanır. PR verisi ve önceki sonuçlar önizlemede yer tutucudur. Fable abb3dfac-1111-4ae1-8697-1295e8ff0743 sonrası görev dolu ve ölçüt boşsa görev esas alınır.
Aynı Agent'a bağlı dört görev, taklit sağlayıcıyla önizleme eşliği ve Chrome'da görev düzenleme geçti. İzin iptalini kalıcı hâle getiren P09 testinde Ref ve Pull aşamalarında yeniden başlatıp tekrar gönderirken sıfır yeni dal ve sıfır PR doğrulandı. pnpm check, 13 Rust, 24 Node ve 2 Chrome testi geçti. Gerçek Lima üzerinde iki farklı hatalı derlemenin son çıktıları iki taslağa gitti, başarılı .NET testi ve onaydan sonra yanıtı kaybolan tek taslak PR uzlaştırıldı (95 saniye). GitHub ve model taklit edildi.

### P21C · İlk gerçek sonuç ve P21D zincir görünümü
Fable 5d1778a1-d1d6-457e-bb5d-fe12af783f71 ve tasarım 6d7e974e-2fc9-4749-8e25-bc917e1909dd. Adım ilk gerçek PR ve girdileriyle çalışır. Onaydan önce ilerleme, PR yorumu veya Slack DM yoktur. Alıcı, politika, SHA, taslak yetkisi ve cihaz tekrar denetlenir. Geçersiz sonuç kabul sırasında gerekçesiyle kapanır. Aynı ayar hesaplanırken kabul gelirse eşdeğer hesaplama beklemeden ilerler. Önceden bekleyenler ayrı seçim ister. Özel komutun çevrimdışı önizlemesi canlı onay yerine geçmez. Gerçek VM'de çevrimdışı No ardından izin verilen ağla Yes alındı, ikinci komutun No kararı ve insan onayına yönlendirme doğrulandı (65 sn).
pnpm check, 13 Rust, 27 Node ve 3 Chrome testi geçti. Node sayısına diğer çalışma ağacındaki depo adresi testi de dahildir. İlk sonuç beklerken SIGKILL, eşzamanlı iki kabul, yeni commit, yetki ve Slack alıcı değişimi, kapanan PR, görev veya bağlantı değişimi, üç ayrı sonucu birlikte seçme ve aynı zincirde gezinme denendi. GitHub, model ve Slack test sunucularıdır. 1280 ve 390 piksel görüntüler kontrol edildi. Dağıtım paketi henüz bu değişikliği içermiyor.

### P21C ve P21D · Süreli bekleme ve gezinme

Fable cd69eb80-d6b5-4467-8a35-78e8817df266 ve tasarım 18247ffa-a6bc-46ce-bf92-969948999b93. Wait adımı 1 dakika ile 7 gün arasında bir süre ve tek devam bağlantısı alır. Aktif iş veya VM tutmaz. Zamanı gelince GitHub üzerinden sabitlenen commit yeniden doğrulanır. Geçici hatada 5 dakikalık arayla en fazla 24 saat yeniden denenir. Eski zincirler ilk sürümle tamamlanır. Kaydetmeden önce bekleyen işler düzenleyiciden açılıp iptal edilebilir. Kapanan PR'da bekleyen otomatik işler sona erer.

Gerçek 60 saniyede süreç kesildi, aynı bitiş zamanı korundu. İlk okumaya 503 verildi. Bir sonraki denemenin saati kontrol edilip test veritabanında öne çekildi, tek çocuk onayı ve sıfır model, VM ve yayın görüldü. İptal, yeni commit ve kapatılan PR ayrıca denendi. pnpm check, 13 Rust, 28 Node ve 3 Chrome testi geçti. 1280 pikselde Workflow ve Runs ekranları kontrol edildi. Gerçek Lima üzerinde iki düzeltme ve onaylı öneri senaryosu 102 saniyede geçti. GitHub ve model taklit edildi.

### P21D · Ortak değişiklik önizlemesi

Fable 48287bb8-df9e-4e73-8005-864c67339465 ve tasarım 12e465ab-1b15-4d2a-ae34-e22f56fceebb. Düzenleme önce aynı veritabanı işlemi içinde denenir ve geri alınır. Projeler, adımlar, yeni sürümler, yeniden ilk sonuç istenecek adımlar ve yetki artışı gösterilir. Onay aynı cihaza ve gösterilen etkiye bağlı, tek kullanımlık ve 10 dakika geçerli. Aktif iş sayısı yalnız bilgi amaçlı. Etkili değişiklikleri doğrudan kayıt reddeder. Bir önceki sürüm aynı önizleme ve onay yolundan geri yüklenebilir. Kütüphane değişirken açık düzenleyicinin kaydedilmemiş içeriği korunur.

pnpm check, 13 Rust, 30 Node, 4 Chrome geçti. Doğrudan kayıt, iki yönetici, cihaz iptali, viewer, çift onay, ara bağlantı, arada iş başlaması, atomik geri alma, ad ve taslak yetkisi geri yükleme, iki sekmede çakışma, 390 pikselde onay kutusu ve Escape sınandı. Eski veriler okunmadı. Mac paketi henüz yenilenmedi.

### P22 · Proje asistanı

- [x] A. Yalnız seçili proje bağlamı, ortak kütüphaneler, workflow değişiklikleri, cihaz ve sürüm denetimleri.
- [x] B. Proje ayarları, runner, denemeler ve iş yönetimi için ortak kayıt ve önizleme.
- [x] C. Assistant ile workflow oluşturma, önceki öneriyi düzeltme ve seçili adımı yerelde çözme.
- [x] D. Elle workflow düzenleme kaldırılır. Masaüstü ve web paneli, etki gösterimi, kapsam, onay ve dar ekran testleri.

P22A · Fable 9b54e893-8a83-4640-8f5f-1a01f91a37df. Yönetici mesajını yorumlayan sağlayıcı yalnız sabit yönergeyi ve o anda girilen mesajı alır. Proje, önceki mesajlar, tanımlar ve değişiklik kapsamı sunucuda kalır. Yeni bir adım girilen dala eklenirken eski hedef korunur. Silme, tetikleyici, bağlantı ve tam akış değişiklikleri ayrı biçimde gösterilir. Aşılan onay veya bekleme adıyla belirtilir. Yönetici kabulü olmadan uygulama yoktur. Agent, kayıtlı adım, workflow ve tek adım işlemleri P21D kayıt yolunu kullanır.

pnpm check ve 14 odaklı servis testi geçti. 6 asistan testi yerel sağlayıcı taklidiyle giden mesajın tam içeriğini, kapsamı, ikinci cihazı, geç gelen yanıtı, ortak düzenleme ve silmeyi, sürüm çakışmasını, onay tekrarını ve hedef değiştirme girişimlerini sınadı. Gerçek sağlayıcıya mesaj gönderilmedi.

P22B · Fable e264b76c-b8dc-4274-9842-9e5aa533e430. Yönetici onayından sonra izleme, yayın, geliştirici listeleri, taslak izinleri, runner sınırı ve sabit kurulum, adım denemesi, manuel iş, iptal ve tekrar deneme mevcut kayıt işlevlerinden geçer. Liste düzenlemeleri ad ve yol bazında yapılır. Önceki ve yeni liste, işlemden etkilenen işler ve modelin oluşturduğu metinler önizlemeye girer. İlk sonuç ve insan onayını Assistant veremez.

İlk turda pnpm check, 13 Rust ve 39 Node geçti. Fable düzeltmelerinden sonra pnpm check ve 10 asistan testi geçti. Kurulumun önizlemesi veritabanında veya kuyrukta bir iş bırakmadı. 26 Aralık kullanıcı kararıyla önceki elle adım ekleme tasarımı iptal edildi. Akışı düzenleme konuşmaya taşınır. Acil durdurma ve insan onayları sağlayıcıya bağlı kalmaz.

P22C · Fable 4122f590-27cc-47c0-9a63-c0ddfc3f7414. Seçili adım, sürüm ve önceki önizleme kimliği yerelde çözülüyor. Birden fazla mesajla hazırlanan workflow, eski bağlantıları koruyarak düzenleniyor. Kayıtlı adımlar adla bağlanıyor, yerel kopyaya geçmek ayrı bir seçim. Başarısız turlar ve bilgi soruları son öneriyi koruyor. Oturum ve öneri süreleri birlikte 30 dakika. Açıkça bırakılan ya da yeni bir öneriyle değiştirilen sürüm artık onaylanamıyor.

pnpm check ve 16 yerel asistan testi geçti. Taklit sağlayıcıda 503, geçersiz JSON, yanlış ad, ikinci sekme, seçili adım sürümü, yanlış proje ve cihaz, salt okunur özet, bekleyen taslağı düzeltme, paylaşılan adımdan ayrılma ve iki kez onay denendi. Sunucuya giden seçim ve öneri bilgileri sağlayıcı isteğinde yoktu. Gerçek model ve masaüstü paneli bu dilimde sınanmadı.

P22D · Fable 5c6f732e-68ca-431e-bfd2-4ba72369990a ve 3c117f91-3bac-4f1c-bbe9-4a22f585d192. Tasarım 002a8013-c401-43bd-bd08-17fb49329fba ve 574aa0ef-881d-4598-b595-312e66edba03. Workflow salt okunur. Oluşturma, adım ve dal değişiklikleri Assistant görüşmesinden önerilir. Uygulama tek kullanımlık onaydan geçer. İzin uyarıları, seçilen adım, proje ve önerinin kısa özeti görünür. Aynı cihazda proje dönüşü ve sayfa yenileme, geçerli öneriyi sunucudan geri getirir. Konuşma metni saklanmaz. Stop eşleşen turu geçersiz kılar, sunucuda zaten bitmişse yeni öneri açıklanır. Çakışma ve kayıp onay yanıtında değişiklik tekrarlanmadan sunucudaki durum okunur.

pnpm check, 13 Rust, 47 Node ve 6 gerçek Chrome testi geçti. 390 ve 1280 pikselde görüntüler incelendi. Yedi adım, PR ve merge girişi, No dönüşü, onayda gerçek etki, seçili adımla düzenleme, ikinci proje ve cihaz, yenileme, geç yanıt ve uyarı görünürlüğü sınandı. Son eklenen kayıp onay yanıtı ve Stop öncesi bitmiş tur ile iki P22D tarayıcı testi yeniden geçti. Ubuntu 24.04 ARM64 üzerinde de 47 Node testi geçti. Sağlayıcılar yerel taklitlerle sınandı. Canlı sağlayıcı ve imzalı WebView üzerinde bu görüşme akışının bağımsız doğrulaması açık.

Workflow haritası · 26 Aralık. Görsel inceleme 3b7f2640-8a87-4de3-b634-2673c1a973e2 ve f0471c6c-9664-46bb-8e1e-b285e3c4f748. Kod incelemesi 78a62998-8d6a-4482-946e-252ca7d49318. PR ve merge girişleri Teams görünümünde, ayrı ve daraltılabilir satırlarda çizilir. Dar ekranda tetikleyici ilk kartın üstüne geçer. Asistan yeni projede hazırdır, kayıtlı bir akışta kullanıcı çağırdığında açılır. Kartlar güncel sürümdeki son otomatik zincirleri özetler. Önceki sürümlerde açık işler ayrı listelenir. Tekrar sınırı ve son No hedefi kaynak kartta kalır. Ortak hedefe giden bağlantı doğru satıra kaydırıp odağı karta verir.

pnpm check, 13 Rust, 47 Node ve 7 Chrome testi geçti. Testler 196 ve 224 piksel genişlikleri, 49 ve 88 piksel bağlantıları, 390 pikselde ilk kartı, tekrarlanan adımı, eski sürümde bekleyen işi, iki tetikleyicinin aynı adıma ulaşmasını ve asistanla düzenlemeyi doğruladı. İlk grafik sürümü ayrıca bağımsız geçici bir Mac penceresinde incelendi. Görüntülerdeki PR ve durumlar yerel test verisidir.

### P07 ve P15 · Linux KVM denemesi

Fable 1c7878a3-7b7c-43a6-adaa-57fe1ea111e7. Ubuntu 24.04 ARM64 üzerindeki 4 GiB test makinesinde, Lima 2.3.0 ile 2 GiB QEMU misafirinde KVM ve host paylaşımı olmadığı doğrulandı. Test sağlayıcısı yalnız Linux debug test ikilisinde bulunur. Üretim motorunun 8 GiB VM ve host rezervi denetimleri değişmedi.

- `bash tests/kvm.sh` 66,18 saniyede kurulum, yerel özel kaynaktan bir paket, .NET 10.0.302 ile derleme, bir test ve VM kapanışını doğruladı.
- `MERGEYARD_TEST_DOCKER=1 bash tests/kvm.sh` 96,63 saniyede gerçek Docker ile Alpine başlattı. İki test geçti ve VM kapandı.
- `MERGEYARD_WORKFLOW=proposal` ile otomatik taslak dalı ve onay akışı 244,68 saniyede geçti. GitHub API ve model yerel test sunucusuydu. Bu çalışma, son yapılandırma kontrolleri eklenmeden önceki test ikilisini kullandı.

Betiğin sonunda motorun VM'i kapatması sınanır. Test hata verirse çıkışta yalnız aynı dizindeki, başlangıçta durduğu doğrulanan probe için kapatma denenir. Aynı test dizininde ikinci eşzamanlı çağrı reddedilir. Gerçek NuGet indirmesi ilk örnekte aranıyordu. Denetim Nucleus örneğini de kapsayacak şekilde genişletildi. Bir tekrarda .NET iki testten birini başarısız saydı. systemd birimi 10 ile çıktı, ancak eski Node testi tek başarılı test gördüğü için geçti. Koşunun asıl hata metni saklanmadı. Dış test artık TRX özetiyle birlikte beklenen test sayısını doğruluyor. Aynı örnek bu düzeltmeyle 151,14 saniyede iki başarı ve sıfır hatayla tamamlandı. Karışık sonuç ayrıca regresyon testinde reddedildi. Bu küçük makinede üretim kapasitesi, üç paralel slot, x86_64 KVM ve canlı Azure Artifacts kanıtlanmadı.

### P13 ve P15 · Çevrimdışı bakım ve bağımsız Linux

26 Aralık. Fable cfd31376-4e10-41fc-8a70-0ae9503cbd20. `diagnose`, `backup FILE` ve `restore FILE` motorla aynı kilidi kullanır. Kaynağın ana veritabanı salt okunur açılır. SQLite çökmüş bir kaynağın yanında paylaşımlı bellek dosyası oluşturabilir. Yeni kopya doğrulandıktan sonra hedefe eklenir. Var olan dosya değiştirilmez. Yalnız aynı MergeYard sürümünün güvenilen yedeği desteklenir. Önceki üründen aktarım yapılmaz.

- Mac’te 13 Rust ve 48 Node testi geçti. Ubuntu 24.04 ARM64’te 48 Node testi geçti. SQLite WAL içinde tamamlanmış işlem, durdurulmamış servis, özel dosya modları, tekrar yükleme, askıdaki yayınlar, eski cihazın reddi ve kaynağın değişmediği denetlendi.
- İnceleme sonrası geri yükleme merge penceresini kaldırır, Slack başlangıcını sıfırlar ve çift yayın riski hakkında uyarır. Mac’te ek denemeler eski tarihli Slack bahsetmesi ve merge, bozuk veya eksik tablo içeren kopya, geçici dosya temizliği ve yeniden denemeyi doğruladı.
- İzole Ubuntu 24.04 x86_64 QEMU yazılım emülasyonunda kullanıcı servisi yeniden başlatma ve sistem açılışı sonrası projeyi korudu. Güncelleme mevcut süreci değiştirmedi. Servis durduktan sonra release motorunun yedekleme, boş dizine geri yükleme, aynı hedefi reddetme ve tanılama komutları geçti. Asıl servis yeniden açıldı. Ayrı debug motorunda yerel GitHub ilk taramasında sıfır iş, sonraki commit’te tek iş, SIGKILL ve yeniden açılışla toplam beş okumada aynı tek iş ve sıfır dış yazım doğrulandı. Bu test fiziksel x86_64 makine veya x86_64 KVM performansını ölçmez.

### P16–P19 · Ölçüme dayalı kapasite ve sıra

26 Aralık. Fable 93b70ca2-ddea-4b82-853c-18515372ceeb. Mevcut kurulumlarda yönetici sınırı korunur. Her VM’de değişen adım ilk ölçümünde tek çalışır. Ölçüm anahtarında adım kimliği, tür, test projesi, dosya, komut, özel erişim ve ağsız deneme modu bulunur. Görünen ad, yapay zekâ metni, izin ve bağlantı değişiklikleri ölçümü sıfırlamaz. Eski genel bellek değeri bütçeye girmez. Son beş başarılı ölçümün en yükseğine yüzde 50 pay eklenir. OOM yaşayan adım sonraki denemede tam bellek alır. Ana makine doluyken daha önce sıraya giren başka bir projeye yer açmak için yeni işler bekler.

- `pnpm check`, 19 Rust ve 48 Mac Node testi geçti. Ubuntu ARM64’te 48 test, inceleme sonrası anahtar ve host sırası düzeltmelerinden önceki derlemeyle geçti.
- 8 GiB VZ üzerinde `node --test tests/slots.mjs` 143,15 saniyede geçti. Elle yazılmış bellek tahmini yok. İlk ölçümler tek tek 6144 MiB bütçeyle yapıldı. Sonra 2048 ve 2187 MiB aynı anda ayrıldı. Yönetici sınırı 1 olduğunda üçüncü iş bekledi. Sabit port isteyen işler sırayla çalıştı. Sonraki üç işin toplamı 6144 MiB ve 3 vCPU oldu. Ortak dilimin gerçek kotası ve üç çalışan cgroup okundu. Bir iptalden sonra diğer iki Git çalışma alanı, özel temp ve paket dizinleri sağlam kaldı. İki etkin iş sırasında motorun zorla kapatılması sonrasında ikisi Interrupted oldu. Yeni iş çalıştı, sıfır rezervasyon ve sıfır dış yazım kaldı. VM kendiliğinden kapandı.
- İlk koşuda iptal edilen satırın son metni “Running configured command” kaldığı için test geçmedi. İptal metni düzeltildi ve test durum, rezervasyon ve gerçek cgroup’lar üzerinden doğrulandı.
- ARM64 KVM’de dar kapsamlı onaylı taslak PR denemesi güncel TRX doğrulamasıyla 259,55 saniyede geçti. Yanıt kaybı sonrasında tek taslak PR ve sıfır kendini tetikleme doğrulandı. Bu deneme bellek değişikliğinden önce yapıldı.

### P23 · TermLoop tarzı abonelik girişi

Plan incelemesi Fable b0868fb2-670a-4e9a-915d-0eedd6f07bbf. Gerçek hesapla giriş henüz denenmedi. İzole test hesaplarında giriş ve bağlantı kesme sonrasında dış oturum dosyaları değişmemeli. İptal ve zaman aşımında yarım oturum, açık port veya alt süreç kalmamalı. Hesaba özel dizin yedeğe girmez, geri yüklemede yeniden giriş gerekir. Yetki iptalinde etkilenen iş Blocked olur, kuyruk korunur ve proje başına tek Problem gösterilir. Linux servisinde kişisel abonelik kullanımı varsayılan kapalıdır. Gözetimsiz kullanıma yalnız dağıtım ve iş türü için sağlayıcı desteği doğrulandığında izin verilir.

- [x] P23A · İlk kullanım ve Connections ekranlarında resmî programla giriş, hesap doğrulama, yeniden açma, iptal ve bağlantıyı kaldırma. Tasarım 52ea11e5-86d6-4c2e-9611-8e68aa2a8867, arayüz a8e00f77-4863-4ea6-ba1a-a648a3f6ddc0, ilk inceleme c8a33111-8530-4b12-ad75-e44f347e9e56.
- [x] P23B1 · Assistant ve salt okunur PR denemesinde kişisel hesap ve model seçimi, tek seferlik araçsız çalıştırma, hesap/kota değişikliği ve iptal sınamaları. Yerel program taklitleriyle doğrulandı.
- [x] P23B2 · Kişisel model seçimi yayınsız okuma adımı denemelerinde, soru ve elle başlatılan salt okunur görevlerde çalışır. Kişisel hesap, ortak tanıma veya otomatik işlere aktarılmaz.
- [ ] P23C · Dağıtım koşulları ve iki sağlayıcıda gerçek hesapla kullanıcı eşliğinde Mac kabul denemesi. Mevcut Terminal ve TermLoop oturumlarının korunduğu burada doğrulanmalı.

İki kez açılan imzalı, test sürücülü Mac penceresinde önce iki ayrı giriş ölçüldü. Düzeltmeden sonra tek yerel profil ve tek giriş var. Masaüstü bileti yalnız yerel Unix soketinden verilir. Yeniden eşleşme eski çerezi geçersiz kılar. Süresi bitmiş yönetici kaydı tekrar yetkilendirilmez. Cihaz iptal edilince yeni eşleşme ayrı bir profil alır. Konsol bileti ve HTTP alanları başka cihazın kişisel hesabını devralamaz.

İkinci inceleme 80ba7fbc-8006-4f44-a822-cc95b7ac6059. Konsol ve süresi bitmiş cihazların masaüstü oturumunu kullanamadığı doğrulandı. İptal edilen bir profil için başarısız çıkış en çok iki kez denenir. Uyarı, program düzeltildikten sonra motor yeniden başlatıldığında tekrar deneneceğini söyler. Etkin, okunabilir bir hesapta resmî çıkışı atlayarak silme isteği reddedilir. Masaüstü soketi varken kabuk bir bağlantı hatasında konsol kimliğine geçmez.

Gerçek programlar yalnız boş, yalıtılmış dizinlerde denetlendi. Claude Code 2.1.358 ve Codex 0.180.0 bu dizinlerde kapalı oturum bildirdi. Başarılı girişler, değiştirilmiş hesap, uyumsuz sürüm, süre aşımı, iptal, cihaz yetkisinin kaldırılması, motorun zorla kapatılması ve yedekten dönüş sahte sağlayıcılarla sınandı. Eski bir programla resmî çıkış yapılamayınca yerel dizini kaldırmak sağlayıcıdaki oturumu veya Anahtar Zinciri kaydını kapatmayı garanti etmez.

### P24 · Doğal sohbet ve esnek workflow

P24 tasarım incelemesi Fable 5f2da1d8-19f3-49ca-a310-b8943ace0d45. Yeni öncelik, kullanıcının tarif ettiği akışı tek mesajda kurabilmesi, görüp sonraki mesajlarla düzeltebilmesi. Adım, dal, tetikleyici ve deneme sayıları kullanıcıdan gelir. Birbirine bağlı workflow düzenlemeleri tek sürümde birlikte kaydedilir. Farklı yönetim işlemleri kendi kapsam ve onaylarını korur.

P24A incelemeleri Fable 3f1f0a0c-ce0c-41ff-8318-29700e7bd351 ve tasarım b848eb2f-f6c4-4095-95ab-bac77c5a66e6. Bir mesajdaki düzenlemeler sırayla uygulanır ve yalnız son graf doğrulanır. Çözülemeyen adımın sırası ve adı gösterilir. Aynı dala eklemeler tarif sırasını korur. Kaydedilen ve önerilen grafik arasında geçiş, yeni adımı seçme ve sonraki turda düzenleme 1380 ve 390 pikselde Chrome ile sınandı. Model yanıtları yerel test sunucusundan geldi.

- [x] P24A · Çoklu düzenleme, taslağı görme, taslaktaki adıma odaklanma ve düzeltme.
P24B incelemesi Fable 06cc4ddc-b016-4bda-9285-0bca08624faa. İlk koşul kabulünde güncel PR yeniden okunuyor. Sayaçlar zincir boyunca her kaynak için bağımsızdır. İki dönüşün aynı girişe ulaştığı ve motorun arada yeniden başladığı test bunu doğruladı. 128 adımlık güvenli üst sınır kayıtta denetleniyor. Yazar ve etiket harf büyüklüğünü göz ardı eder. Yerel GitHub ve model taklitleri ile koşul, yeniden adlandırma, eksik sayfa, değişen etiket, birleşen yollar ve onay öncesi bütçe reddi sınandı.

- [x] P24B · Kullanıcı tanımlı koşullar, birden çok bağımsız tekrar ve dal birleştirme. Başarısız teknik denetim No sayılmaz.
P24B2 incelemesi Fable 52e3dc07-186e-4fb0-ae9c-1db5eb7eadb6. Adı farklı hedef eklenirken diğer dallar korunur, kaldırılan hedefin adı ve tekrar eklendiğinde aradaki olayların işlenmeyeceği gösterilir. Sayfalama en eski güncelleme kayıtlı zamandan eski olduğunda durur. Eski MergeYard takip zamanının korunması, dal kesintisi, yeniden başlatma ve kaldırılan dalın başlamış zinciri sınandı. Eski Teams verisine erişilmedi. Bu dilimin geçici kopyasında pnpm check, 20 Rust testi, 60 Node testi ve gerçek Chrome’da 10 tarayıcı testi geçti. Testlerde dış hizmetler yerel sunucularla temsil edildi.

- [x] P24B2 · Farklı hedef dallarda bağımsız merge tetikleyicileri ve ayrı harita satırları.
- [x] P24C1 · Bir mesajdaki ortak tanım, workflow ve proje işlemlerine ayrı onaylar.
- [x] P24C2 · Uygulama ve proje bağlamı, tüm ekranlardan erişim, modelden bağımsız yerel sorgular ve proje oluşturma.
- [x] P24C3 · Seçili işle ve adımla konuşma, bağlamı görme ve kaldırma, diğer ekranlardan taslağa dönme.

P24C1 incelemesi Fable 12157592-a33d-4293-b968-dfa35c13b95e. Seçili adımın kimliği sıradaki öneri hazırlanırken tekrar denetleniyor. Sunucu, Agent ve kayıtlı adımı birbirine bağlı workflow düzenlemelerinden önce hazırlıyor. İzleme ve yayın açılışı sona bırakılıyor. Sıra değiştirilmeye karşı korunuyor. Başarısız bir önizleme kalan önerileri adıyla bildiriyor. `pnpm check`, hedefli 27 Node testi ve Chrome’da tek mesajdan Agent, workflow, yenileme, izleme önerisini atma senaryosu geçti. Model yanıtları yerel test sunucusundan geldi.

P24C2 incelemeleri Fable b56c3020-7fb2-41ce-94f7-6005b3dfa7d7 ve tasarım 8c5659cf-e04c-4ce7-8a71-f44b5783602e. Yönetici her ekranda aynı paneli kullanır. Panel açıkken tek proje seçici kalır. Taslak adım adlarıyla ve sıradaki değişiklikle birlikte görünür. Yerel denemelerde yanlış, eksik veya tahmin edilen ad GitHub sorgusundan önce reddedildi. Yönlendirme izlenmedi. Chrome’da proje oluşturma yanıtı düşürüldü. Aynı yönetici bir başka model çağrısı olmadan kalan öneriyi açıp uyguladı. Diğer yöneticiye bağlantı gösterilmedi. Ayar değişince eski öneri geçersiz kaldı. 390 ve 1380 pikselde panel ve harita görsel olarak kontrol edildi.

P24C3 incelemesi Fable c7227936-a276-4c9e-b65d-d7276c120992. Seçilen işin projesi model çağrısından önce denetlenir. Sunucu kimliği öneri sırasına sabitler ve son olay değiştiğinde eski onayı reddeder. İş özeti maskelemeden sonra kısaltılır. Kayıtlı adım adıyla sürüm gösterilir. Soru ve adım denemesinde PR numarası seçili işten alınabilir. İş kimliği ve PR uyuşmazlığı reddedilir. pnpm check, 35 hizmet testi ve Chrome’da 4 odaklı test geçti. Dar ekranda iş özeti, seçimi kaldırma ve yalnız açık onayla iptal sınandı. Model yanıtları yerel test sunucusundan geldi.

- [x] P24D · Chrome ve yerel hizmetlerle başarılı ve reddedilen değişiklikleri, işleyen akışı ve dar ekranı doğrula.

P24D incelemesi Fable 92094ea0-23a6-47f5-9389-16eb3e829700. `node --test --test-name-pattern=P24D tests/assistant-browser.mjs` ile boş kurulumdan dört ayrı onay, taslakta bir görevi düzeltme, ilk taramada eski PR’ı atlama ve ilk sonuçları bekletme doğrulandı. Aynı grafikte bir zincir ilk koşulda durduruldu. Başka bir zincir ilk No sonrasında kanıtı açıklayıp incelemeyi tekrarladı. Sonraki adım yalnız son denemenin kanıtını aldı. İnsan kararı ayrı kaldı. Reddedilen taslak 390 pikselde kaydı değiştirmedi.

İnceleme sonrası iki farklı merge hedefi ayrı insan kararları aldı. Etiketsiz PR ve tekrar sınırını tüketen PR doğru yerde durdu. On dört adım çalışmasında GitHub yazımı ve yayın niyeti oluşmadı. Seçilen iş bağlantısı canlı olaydan önce gelirse bir defalık yenilemeyle açıldı. Geçersiz, eski ve izleyicinin kapsamı dışındaki bağlantılar açılmadı. İş penceresindeki iki düğmenin çakışması düzeltildi. Önceki P22D ve P24C testleri bekleyen model yanıtının durdurulmasını ve öneri sırasının ortasında vazgeçmeyi ayrıca kapsar.

Modelin Türkçe talebi yorumlaması, yama içindeki talimata gerçek modelin tepkisi veya gerçek bir dış yayın bu testte sınanmadı. GitHub ve model yanıtlarını yerel test sunucusu verdi. Onay bekleyen taslaklar yalnız bellekte tutulur ve motor yeniden başlatıldığında düşer.
- [ ] P24D canlı dil denemesi · Aynı Türkçe talebi gerçek sağlayıcının çıktısıyla değerlendir ve kaç turda kurulduğunu kaydet.

### P24D · İlk onaydan önce tüm önerileri doğrulama

İki Türkçe talebi ağ erişimi kapalı yerel bir modele verdiğimizde model başarı bildirdiği halde geçersiz workflow’lar üretti. Eski sırada proje ve ortak Agent için verilmiş onaylar geçerli kalıyor, ancak kullanıcının istediği akış kurulamıyordu. Asistan artık önerinin durumunu sunucudan bildiriyor. İlk onay sunulmadan önce tüm sıra aynı çözümleme ve kayıt koduyla, sonunda geri alınan tek işlemde sınanıyor.

Fable 7b587651-5241-4e3a-988f-c3ea28e29ef6 bulguları doğrultusunda yeni model kimlikleri veritabanı kilidi bırakıldıktan sonra ve ilk onaydan önce denetleniyor. Seçili adımın varlığı da denetleniyor. Bir model sonradan erişilemez olursa önceki onaylar korunur ve kalan değişiklikler uygulanmaz. 37 sunucu testi, iki Chrome testi ve pnpm check geçti. Bağlantısız graf ve geçersiz model hiçbir kayıt bırakmadı. Runner kurulumu ve adım denemesi içeren öneri iş başlatmadı, SSE akışına olay vermedi ve atıldığında veri bırakmadı.

### P07, P12 ve P16–P19 · Üretim kapasitesiyle ARM64 denemesi

İnceleme Fable c9ec33bb-174c-43c6-8e20-0bcf730d327f. Ayrı bir Ubuntu 24.04 ARM64 test makinesi üzerinde KVM kullanan QEMU misafirinde 4 vCPU, 8 GiB ve Lima 2.3.0 kullanıldı. Test makinesinin kendisi Apple Silicon üzerinde iç içe sanallaştırmaya izin veren bir VZ misafiriydi. Misafire ana makine dizini bağlanmadı. Debug motorunda üretim kapasite denetimleri ve Lima sürücüsü çalıştı. Yerel test sunucuları GitHub, model ve özel NuGet kaynağının yerini aldı.

| Deneme | Ölçülen sonuç |
| --- | --- |
| .NET ve Testcontainers | Soğuk restore, gerçek Docker ve Alpine ile iki test başarılı. 117 saniye. |
| Üç eşzamanlı iş | Farklı iki iş için 2048 ve 2187 MiB. Üç ayrı birim, iptal, özel erişim ve motorun zorla kapanmasından sonra toparlanma geçti. 294 saniye. |
| Taslak PR | İki düzeltme, son test, onay ve kayıp yanıttan sonra tek PR doğrulandı. 243 saniye. |
| Fork ve özel paket erişimi | Kaynak indirilmeden ret. Ardından iki başarılı test. Erişim geri çekildiğinde sıcak önbelleğe karşın restore engellendi. Yeniden izin verilince iki test geçti. Toplam tek paket indirmesi. 194 saniye. |

Mac’te VZ ile aynı fork, Docker ve özel paket erişimi denemesi 98 saniyede geçti. Her koşunun sonunda probe durumunun Stopped olduğu ayrıca denetlendi. Bu sonuçlar fiziksel x86_64 KVM veya gerçek Azure Artifacts erişimini kanıtlamaz. P18 için Mac ve Linux testlerinde aynı hedef dala iki onaylanmış yazar geldi. İlk istek yanıtlanmadan ikinci iş başlamadı. Hedef SHA değişince ikinci iş durdu ve yazma yapmadı. Bu, aynı motor için yerel GitHub sunucusuyla sınandı.

Erken reddedilen Docker işi henüz hazırlanmamış nesne listesini aramaz. Ağ ve Docker dökümü doğrulanmadan iş başlamaz. Temizlikte komut zincirindeki hata karşılaştırmanın başarılı sayılmasını engeller. Ağ kuralı proje VM’inde kalması gereken erişim engelidir. Docker altyapısı çalışmıyorsa proje başına tek Problem oluşur. Docker işleri sıradaki yerlerini koruyarak Waiting durumunda kalır. Diğer işler ve yönetici onaylı kurulum çalışabilir. Başarılı kurulum bekleyenleri tekrar sıraya alır. İptal edilen işler geri gelmez. Bu son davranış bellek içi veritabanı ve test sağlayıcısıyla sınandı.

### P13 · İki VM ile Mac paketini değiştirme

Fable 91d4a0a3-0988-42ee-98d8-1428f94c955a ve bb7718b7-d9de-4083-8d8c-5014503a7b19. Apple Silicon Mac, 16 GiB bellek ve tek VM kapasitesinde `node --test tests/mac-update.mjs` iki ayrı kipte çalıştı. Her birinde yeni bir geçici kullanıcı dizini ve yerel GitHub ile model sunucuları kullanıldı. Kurulumdaki bir dosya veya servis değiştirilmedi.

- Model işi sürerken yalnız test motorunun işlemi SIGSTOP ile duraklatıldı. Paket değişti, işlem SIGCONT ile sürdü. Yeni pencere aynı adrese ve eski motorun derlemesine bağlandı. Tek istek ve tek sonuç kaydedildi. Bu, fiziksel uyku deneyi değildir.
- `MERGEYARD_TEST_VMS=1` ile host dizini bağlanmadan iki gerçek VZ misafiri kuruldu. Bu kez motor duraklatılmadı. 2048 MiB bütçeli bir komut sürerken paket değiştirildi. İki proje için aynı anda rezervasyon gözlenmedi. Dört arşivin sırası east, east, west, east oldu. Aynı projedeki daha genç iş diğer projenin önüne geçmedi.
- Boşaltma yönetici isteğiyle başladı. Etkin model ve komut işleri bitti. Yeni denemeler 503 aldı. Yeni motorun çevrimdışı tanılama ve yedekleme komutlarıyla incelenen veride iki iş Queued olarak kaldı. Açık rezervasyon yoktu. Her iki VM de durmuştu. Yeni pencere açılınca bu iki iş sırasıyla tamamlandı. Toplam yedi kayıt Done oldu. GitHub yazımı yoktu.
- İnceleme sonrasında test, diğer Lima ve QEMU süreçleri varken başlamayacak ve her bileşenin temizliğini ayrı deneyecek şekilde değiştirildi. Paket kopyalanamazsa eski paketin araçları kullanılabilir. Temizlik doğrulanmazsa test dizini korunur. İki koşu 8 ve 184 saniyede tekrar geçti.
- Yerel test imzalı iki 0.1.0 derlemesi aynı şemayı kullandı. Motor, veri dizinindeki derlemeye özel runtime kopyasından çalıştı. Bu deneme yerinde ikili değişimini, otomatik güncellemeyi, sürüm veya şema geçişini, /Applications dizinini, karantinayı, App Translocation ya da noter onayını kapsamaz.

### P21 ve P22 · Aynı sohbeti Mac ve tarayıcıda yürütme

Fable ea7ade8f-4c2a-4183-b88b-456e2ec19ba3. `tests/identity-browser.mjs` aynı tarayıcı işlemlerini Chrome ve WKWebView’da çalıştırdı. Boş kurulumda proje, bir Agent, bağımsız proje izinleri ve dört görev içeren workflow ayrı onaylarla kuruldu. Taslak kaydedilmeden ikinci görev seçilerek düzeltildi. Ortak Agent güncellenince dört görev de yeni sürüme geçti. Her onayda uyarı kutusu görünür olmalı ve işaretlenmeden kayıt yapılamamalı. Kullanıcı mesajlarının dördü de yerel sağlayıcıya ayrı ayrı gitti. Bu sırada iş başlamadı.

Sunucuda proje izninden `src/` kaldırılınca yalnız `tests/` kaldı. Kapsam dışındaki görevin istem önizlemesi reddedildi. Aynı görev denemede model çağrısı yapmadan durdu. İki okuma denemesinde çalışma anındaki model isteği incelendi. Sürüm 1 eski, sürüm 2 güncel uzmanlığı ve kendine ait görevi içerdi. GitHub test sunucusu yalnız GET aldı.

Mac sınaması geçici kaynak kopyasından üretilen, yerel ad-hoc imzalı bir debug penceresi kullandı. Başlangıç ve sonuç bildirimi için test sürücüsü eklenen pencere gerçek WKWebView ve değişmemiş web arayüzüyle geçici test motoruna bağlandı. Üretim kabuğuna test kodu eklenmedi. Bu senaryo paket imzasını, dağıtılan gezinme kuralını veya gerçek bir sağlayıcının Türkçe yorumu nasıl yaptığını sınamaz.

### P16–P19 · Nucleus örneğiyle sıra etkisi ve iptal

Fable 900b9a35-fc29-4a90-afa5-51efd167f95b. Apple M4 ve 16 GiB ana bellekte, Lima VZ üzerinde 4 vCPU, 8 GiB Ubuntu ARM64 misafiri ve .NET 10.0.302 kullanıldı. Nucleus cb626e35dd2845284dbccbbfe723da1a6ae47c0a sürümündeki ApiKey test projesi ve kaynak bağımlılıklarıyla ölçüldü. Arşiv 24 proje, 1133 C# dosyası ve dört kök yapılandırması içerdi. Diğer test projeleri ve kaynak dışı varlıklar kapsam dışı. İlk çalışmada yerel özel paket sunucusundan beş paket indirildi.

Her satırda duran VM açıldı, üç iş tamamlandı. Süre VM açılışını ve 500 ms aralıklı motor yoklamasını içerir. İş sınırı sırayla 1, 3, 3 ve 1 seçildi. Bellek sütunu birim dışından örneklenen en yüksek çalışma kümesinin iş başına MiB değerlerini gösteriyor.

| Sıra | Sınır | Süre (s) | Çalışma kümesi (MiB) | Misafir örneği | En çok eşzamanlı birim |
| --- | ---: | ---: | --- | ---: | ---: |
| 1 | 1 | 197,95 | 879, 918, 918 | 86 | 1 |
| 2 | 3 | 94,58 | 833, 864, 846 | 42 | 3 |
| 3 | 3 | 96,19 | 849, 835, 835 | 42 | 3 |
| 4 | 1 | 198,34 | 918, 889, 918 | 82 | 1 |

On iki işin tamamında onar test geçti. Her üçlüde özel kaynakta 15 doğrulanmış önbellek isabeti ve sıfır yeni paket indirmesi görüldü. Genel NuGet trafiği bu sayaçlarda yoktur. Her etkin işin misafirdeki memory.max değeri motorun 2048 MiB tahsisiyle eşleşti. Dosya önbelleği dahil cgroup tepe değeri 2048 MiB oldu. Önceki sürümün tam MiB değerlerini bir fazla gösteren yuvarlaması düzeltildi. Misafirde çalışan birimler, motorun gördüğü en yüksek sayıdan bağımsız olarak yaklaşık iki saniyede bir sayıldı. Örnekler arasındaki çok kısa değişimler ölçülmedi.

Son üçlüde işler birlikte çalışırken 17 numaralı işe iptal gönderildi. Son durum Cancelled, karar boş, CPU ve bellek kaydı yoktu. Komşu iki iş de onar test geçti. Tüm rezervasyonlar kalktı ve VM durdu. İptal anındaki kesin derleme alt aşaması ölçülmedi. Bu tek iş yükü için gözlenen süreler farklı projelere genellenemez.

### Kalan kabul çalışması

- [x] Son workflow haritasını ve önceki sürümde kalan işlerin görünürlüğünü denetle.
- [x] Ayrı Ubuntu ARM64 makinesinde KVM ve Testcontainers denemesini yap.
- [x] Linux x86_64 paketiyle kurulum, yeni olay, yeniden başlatma ve güncelleme deneyi. Emülasyonu fiziksel makineden ayrı belirt.
- [x] Aşama 7 için çevrimdışı yedekleme, doğrulama ve boş hedefe geri yükleme. Mevcut veri ve önceki ürün dizinleri korunmalı.
- [x] P12 ve P18 için fork, sırların ayrılması, özel paket iptali, ön hazırlık ve aynı hedefe yazan iki işi denetle.
- [x] P13 için Mac güncellemesini, iki projeyi ve yalnız motor sürecini duraklatmayı doğrula.
- [x] P16–P19 için kalıcı Nucleus betiğiyle seri ve paralel iş sürelerini ve bellek kullanımını karşılaştır.
- [x] Mac WebView üzerinde P21 ve P22 konuşma akışını doğrula ve uygulama imzasının kapsamını açıkla.
- [x] P23A · Yalıtılmış CLI taklitleriyle ilk kurulum ve Connections üzerinden iki sağlayıcıda ayrı ayrı giriş, iptal, yeniden deneme, süre aşımı, yeniden açılış ve bağlantı kesme. Başka cihazın veya viewer’ın giriş işlemini göremediğini ve tamamlayamadığını doğrula.
- [x] P23B1 · Her iki programın test sürümüyle anahtar girmeden bir Assistant mesajı ve yayınsız PR denemesi çalıştır. Kota, geçersiz hesap ve bağlantı kaybında ücretli API’ye veya diğer hesaba geçilmediğini doğrula.
- [ ] P23C · Kişisel Mac ve ekip sunucusu için izinli kullanım biçimlerini, CLI sürümlerini ve gerçek deneme sonuçlarını ayrı kaydet. Araç, hook, sır, VM ve başka oturuma erişim sınırlarını sına.
- [ ] P01–P24 kanıtlarını, açık kalan bağımlılıkları ve iki paketin son test sonuçlarını birlikte değerlendir.

### P23B1 · Kişisel Assistant ve PR denemesi

Fable 84d5612f-81f5-49b3-813e-097b38fd4afa, arayüz ad0a8cd1-1574-491d-a6d8-186ba783b6b3. Kaynak seçimi yalnız sekmede kalır. İş ve seçilen cihaz, sağlayıcı, hesap özeti, model aynı SQLite işleminde eşlenir. Yönetici iş ayrıntısında sağlayıcı ve modeli görür. Hesap adı, kimlik özeti veya oturum içeriği genel durum yanıtına girmez. Yetki ve hesap yeniden kontrol edilir. Otomatik API geçişi yoktur. Etkin olmayan hesaptaki sorun proje ve sağlayıcı başına tek satırda tutulur. Geri yükleme kişisel iş bağlantılarını siler.

İncelemede belirtilen eşzamanlılık yarışı düzeltildi. Deneme meşgul hesabı en fazla 120 saniye bekler. Tekil sohbet isteği meşgul durumunu hemen bildirir. Yeniden deneme kaygısı düz PR denemesinde tekrar üretilemedi. Otomatik zincir veya görev gerektiren üç ayrı karar ikinci cihazda 409 verdi. Bir meşgul sohbeti durdurmak sıradaki işi ilerletti, çalışma sırasında cihazı iptal etmek çalışan programı durdurdu. Özgün terminal profillerinin benzetimleri değişmedi.

Mac’te pnpm check ve 23 odaklı test geçti. Chrome üzerinden iki sağlayıcı seçimi, yeni model, yeniden yükleme, PR denemesi, bağlantı kaybı ve 390 piksel yerleşim sınandı. İki programın yalıtılmış test sürümü kendi dosyasına erişebildi. Dışarıda bırakılan dosyayı okuma ve değiştirme, kabuk çalıştırma ve yerel TCP bağlantısı işletim sistemi tarafından engellendi. Araç, onay, hatalı hesap ve kota yanıtlarıyla sunucu API çağrısı oluşmadı.

Kurulu programlarla ayrıca boş profilde, ağ kapalıyken başlangıç denendi. Claude Code 2.1.358’in ortak geçici dizine erişimi reddedildi. CLAUDE_CODE_TMPDIR işin özel dizinine yönlendirilince başlangıç kaydı boş araç ve MCP listelerini doğruladı. Codex 0.180.0 salt okunur, ağsız ve geçici bir thread açtı. Normal kullanımda işletim sistemi programın dış HTTPS ve DNS bağlantılarına izin verir. Alan adı sınırlaması yoktur. Gerçek oturumla macOS Anahtar Zinciri ve sağlayıcı yanıtı henüz kanıtlanmadı.
### P23B2 · Aynı hesapla eşzamanlı çalışma

Fable incelemeleri 17b3894f-d7b8-4ef3-b369-68f4220a0420 ve cd83f8b6-ff52-425d-9a6c-e0c85a52d7f8. Önceki sürümde bekleyen iki kişisel deneme otomasyonu geciktirebiliyordu. Masaüstü bileti yenilendiğinde engellenmiş görev sahibini kaybediyordu. Her iki hata önce testte tekrarlandı.

Aynı abonelikle iki deneme ve bir sohbet eşzamanlı çalışırken sunucu otomatik incelemeyi bitirdi. İptal edilen tek çağrının süreci kapandı, diğerleri çalışmaya devam etti. Durum okuması çağrıları sıraya sokmaz. Giriş ve hesap değişimi ayrıcalıklı kilit ister. Bağlantıyı kesme, yeni çağrıları durdurup etkin olanların bitmesini bekler. Kullanıcının çalışan işlerini koruma kararı nedeniyle etkin çağrılar kendiliğinden iptal edilmez. Cihazın yetkisini açıkça iptal etmek ise çalışmayı durdurur.

Her çağrının kendi HOME ve çalışma dizini vardır. Doğrulama çağrı öncesi ve sonrası aynı ortamda, aynı macOS kısıtlarıyla çalışır. Programın kendi hesap dizini paylaşılır. Diğer isteklerin dosyaları ve uygulamanın onay işaretleri bu kapsamın dışındadır. Yalnız süresi dolan yerel pencere yeniden açıldığında kendi görevlerinin sahipliği korunur. İptal edilmiş cihazın veya başka bir yönetici oturumunun işleri devredilmez.

28 temel ve 5 yeni test, yerel test programlarıyla geçti. Yeni kontroller istek sırasında farklı kimlik, onayla aynı anda başlayan iş ve yeniden başlatma sonrası kuyruk durumunu kapsar. Yerel Mac’te iş ilerler. Kişisel işçisi olmayan sunucuda neden belirtilerek durur. Geçici imzalı WebView kopyasında iki açılış, her iki test programıyla sohbet ve PR denemesi geçti. Gerçek hizmette paralel oturum yenileme P23C kapsamındadır.

### P25 · Bağlam, esnek akışlar, model seçimi ve plan onayı

26 Aralık kullanıcı kararı P22’deki tek mesaj sınırını, P23B’deki yalnız sunucu modeline bağlı Agent tanımını ve P24’teki her kayıt için ayrı onay yaklaşımını değiştiriyor. Kullanıcı düzenlemeleri konuşarak yapar ve sonucu haritada görür. Proje verisi, eski workflow sürümleri ve geçerli çalışmaları korunur.

- [ ] P25A · Asistanın kullanıcının kapsamına göre workflow, taslak, kayıtlı tanımlar, işler ve sorunlar için gerektiğinde okuma yapması. Konuşma geçmişi, temiz konuşma, sır maskeleme ve bağlamın kullanıcıya gösterilmesi.
- [ ] P25B · Gerçek paralel işler, birleşim, koşullu dallar, sınırlı döngüler, seçilen çıktılardan tipli alan aktarımı ve yeniden kullanılabilir alt akışlar.
- [ ] P25C · Agent sağlayıcı ve modeli. Sunucu anahtarı olmadan kişisel Agent tanımlama, doğru hesapla açıkça başlatılan işler ve dış yazım sınırı.
- [ ] P25D · Kayıt öncesinde tam harita. Birbiriyle ilişkili ayarları tek işlemde tek kararla kaydetme. Dış yazımlar ve yetki genişlemeleri için ayrı onaylar.
- [ ] P25E · Üç farklı inceleme eşzamanlı çalışır. Tüm sonuçlar bir değerlendirmeye girer. Yüksek risk insan kararı bekler, düşük risk ilerler. İptal, hata, yeniden başlatma ve eski SHA sınırları doğrulanır. Fable incelemeleri ve iki platformun sonuçları kaydedilir.
