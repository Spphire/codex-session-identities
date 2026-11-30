# Building On Windows

The encrypted-history candidate in patch 0011 is built, tested and deployed on
Apricity, including a real official -> NoeMatrix -> official conversation.
See [ENCRYPTED-HISTORY.md](ENCRYPTED-HISTORY.md) for its request policy, evidence
and remaining general-release checks. Older release verification below predates
this candidate; the patch manifest still distinguishes it from a general release.

Prerequisites: Git, Node.js 24+, Rust 1.95.0 MSVC toolchain, Visual Studio C++ build tools, Windows .NET Framework C# compiler, and an installed Windows Codex Desktop. Builds may require substantial disk space and time.

## Patched Backend

Run from the repository root in a PowerShell shell configured for the MSVC compiler:

```powershell
git clone https://github.com/openai/codex.git upstream
git -C upstream checkout 0c7362d121d1c7f69540262425fd4e2209fd8e8d
.\patches\apply.ps1 -Repository .\upstream -CheckOnly
.\patches\apply.ps1 -Repository .\upstream
Push-Location upstream/codex-rs
try {
    cargo +1.95.0 build --release -p codex-app-server --no-default-features
    if ($LASTEXITCODE -ne 0) { throw 'Backend build failed' }
} finally { Pop-Location }
```

The patch preflight requires the exact baseline commit. It refuses a different revision and detects an already-applied series. Use an independent checkout when porting; never change the baseline manifest without testing the new version.

## Sidecar Executables

```powershell
.\build-native.ps1
npm test
powershell -NoProfile -ExecutionPolicy Bypass -File test/vault-test.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File test/panel-elevation-check.ps1 -FixtureDirectory .\work\panel-elevation-fixture
node bridge-health.mjs
node --test test/bridge-health-smoke.mjs
node test/runtime-smoke.mjs upstream/codex-rs/target/release/codex-app-server.exe legacy
node test/runtime-smoke.mjs upstream/codex-rs/target/release/codex-app-server.exe paginated
node test/side-chat-identity-smoke.mjs upstream/codex-rs/target/release/codex-app-server.exe
node test/ephemeral-fork-identity-smoke.mjs upstream/codex-rs/target/release/codex-app-server.exe legacy
node test/ephemeral-fork-identity-smoke.mjs upstream/codex-rs/target/release/codex-app-server.exe paginated
node test/switch-blocker-smoke.mjs upstream/codex-rs/target/release/codex-app-server.exe
```

`build-native.ps1` uses `rustc` from PATH; select Rust 1.95.0 before running it. Native launcher integration tests under `test/` use isolated fixture processes rather than restarting the production Desktop. Read their parameters before running them.

Optional panel UI QA: install Playwright locally (not a runtime dependency), ensure Microsoft Edge is present, then run `node test/panel-ui-smoke.mjs <screenshot-directory>`. It uses only synthetic identities and checks duplicate grouping, guarded removal and desktop/mobile layouts. `PLAYWRIGHT_MODULE` can instead point to an existing Playwright entrypoint.

Real routing QA is separate and billable: `node test/real-identity-routing-smoke.mjs <installation> <API-profile-id> <private-report>`. It requires a system official profile, an independent official profile, and a registered API profile. The independent account may match the system account or be distinct; the report distinguishes these cases. It creates isolated chats and short-lived credential copies without refresh tokens; a transparent loopback relay forwards requests to the original HTTPS endpoints and records only credential/account-match booleans and HTTP status. It selects an available Luna model, low reasoning and standard tier. With Node.js 24.19+, the relay honors configured HTTP proxies, and the backend bypasses those proxies for the temporary loopback relay only. Keep reports private and run only with the account owner's consent.

Optional fourth/fifth arguments select an exact backend executable and model, e.g. `<backend.exe> gpt-5.6-luna`. This bypasses the bridge to verify the identity implementation in a particular compiled backend, and records its SHA-256. Without those arguments the test uses the configured installed bridge/backend.

## Package

`payload-files.json` is the canonical runtime-file inventory. Both release staging
and panel updates read it through `payload-files.ps1`; add a new runtime module or
browser asset there with its `panelUpdate` flag. Node dependency-closure tests
reject missing runtime modules. Always use a new output directory for a build.

Read-only real official-usage QA: `node test/real-official-usage-smoke.mjs <installation>`. This performs no model inference, verifies that registered official accounts each return quota data, and checks that original auth-file hashes are unchanged. Its output contains real quota/credit values; keep it private. The optional browser QA also checks quota bars and Credits labels with synthetic values.

```powershell
.\build-release.ps1 -PatchedAppServer .\upstream\codex-rs\target\release\codex-app-server.exe -BackendRuntimeDirectory .\validated-backend-runtime -OutputDirectory .\dist\windows
Compress-Archive -Path .\dist\windows\* -DestinationPath .\dist\CodexSessionIdentity-Windows.zip
```

The packager includes Node.js, launcher binaries, scripts, the web UI, patches and licenses. It records payload SHA-256 hashes. BackendRuntimeDirectory must contain the three companions validated with that backend (codex-code-mode-host.exe, codex-command-runner.exe and codex-windows-sandbox-setup.exe), plus manifest.json mapping those names and codex-app-server.exe to SHA-256 hashes. Build or obtain them from the matching backend release and run the native execution probe before publishing. The installed official CLI continues to serve Desktop startup policy and catalog requests; Desktop updates must never replace the pinned backend companions. Launch rejects missing/mismatched manifests before stopping the existing Desktop, and preflight executes a real code-mode result plus nested Get-Location against loopback model responses without real accounts.

For updates, `prepare-update.ps1` prepares a candidate checkout and tests; it does not prove Desktop compatibility. Verify both official-account switching and official/API switching, model catalog, Fast, tool execution, restart and panel authentication before deployment.

Follow the full [version-alignment checklist](VERSION-COMPATIBILITY.md#update-checklist), including native paginated forks, remote registration and a real phone reconnection. Never treat reporting the installed version as proof that an older source checkout implements newer features.

Performance checks and reproduction commands are in [PERFORMANCE.md](PERFORMANCE.md). Record build optimization flags alongside timing results. v0.1.2 was a dev build; v0.1.3 uses release with opt-level 3, debug 0, LTO false and 16 codegen units. The command above uses the upstream default release profile; set `CARGO_PROFILE_RELEASE_DEBUG=0`, `CARGO_PROFILE_RELEASE_LTO=false` and `CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16` to reproduce the measured profile. `prepare-update.ps1 -Build` now builds its runtime candidate in release mode. Comparing the old dev binary to the optimized original CLI does not isolate patch-only cost.

Patch preflight simulates overlapping patches sequentially in private Git indexes, then applies one combined change atomically. Both a clean full-series replay and already-applied detection were verified. The user's real index and unrelated changes are preserved. A partially applied series still requires review; start with a fresh pinned checkout when upgrading source patches.

For a real routing model override without a backend override, set `IDENTITY_TEST_MODEL` (e.g. `gpt-5.6-luna`). Explicit command-line model arguments take precedence. An upstream capacity failure is a failed request, not a successful identity test.


The eighth native patch adds thread/browser/read and thread/browser/reload. After building, run test/sidebar-browser-native-smoke.mjs from an isolated QA source directory with arguments <existing-test-installation> <candidate-backend.exe>. It uses a synthetic MCP host and loopback model fixture, checks busy/unconfigured/unloaded guards, forces a reconnect without modifying configuration and verifies sibling catalogs remain unchanged. This validates the native reconnect path; it is not a live website authorization or IAB page-operation test.


The ninth patch replaces persistent fork identity coupling with one-time identity inheritance. Run test/fork-independent-identity-smoke.mjs <candidate> for an active fork with a legacy parentThreadId binding; its loopback server records actual per-request credentials while the root switches independently. Passing <old-candidate> legacy reproduces the previous blocker. The side-chat and ephemeral-fork fixtures now assert independent ordinary-fork accounts. The blocker fixture asserts a fork's background terminal does not block the root, while the same terminal still blocks switching its own session.

## Audit regression commands

Use Node 24 or later (the full package ships it). A machine's unrelated Node 20
installation cannot run the SQLite tests. Run these from the repository root:

```powershell
npm test
node --test test/bridge-health-smoke.mjs
node test/native-audit-checks.mjs <paired-backend.exe> <new-report-directory>
node test/windows-audit-checks.mjs <staged-payload> <new-fixture-directory>
node test/package-update-smoke.mjs <full-release-directory> <small-update-directory> <new-fixture-directory>
node test/patch-replay-smoke.mjs <upstream-repository> <new-report-directory>
node test/panel-ui-smoke.mjs <screenshots>
node test/api-identity-ui-smoke.mjs <screenshots>
node test/ui-selection-smoke.mjs
```

Native checks use loopback models and synthetic credentials. The Windows runner
uses Windows PowerShell's own module path and fixture-owned processes. Package
update verification requires Git history at `d9727e7`, copies that baseline into
an isolated installation, and proves both rollback and a successful small update.
The Node runtime is hard-linked inside that same-volume fixture to limit disk use.
The native runner accepts optional case names after its two positional arguments
when retrying a failed fixture. Keep original failed reports alongside reruns.

## Persistent side chats (2026-11-17 candidate)

Patch 0015 backports the Desktop `attachToSource`, `attachedToThreadId`, and
`includeAttachedThreads` contract. Attached forks remain durable independent
chats, but ordinary `thread/list` hides them. They inherit an identity once;
switching a parent does not switch its side chats. Parent deletion is rejected
while attached children remain.

Older state databases use a separate `identity_attached_threads` table. The
backport does not consume official migration numbers or pre-create official
columns. Existing official `attached_thread_parent_id` relations are read, and
new attachments are mirrored into that column when it already exists.

A paired payload may declare `attachedThreadsRevision: 1` in its manifest.
Installation derives its capability flag from that payload. The launch preflight
then verifies actual attachment behavior using an isolated temporary home,
synthetic credentials, and loopback model responses. A newer reported CLI version
alone is not proof that this behavior works.

```powershell
node test/attached-side-chat-native-smoke.mjs <paired-backend.exe>
```

This verifies list visibility, empty side chats, pagination, searches, independent
identities, restart continuity, parent deletion protection, and coexistence with
the official attachment column. It does not prove support for every newer
Desktop protocol feature. The user's existing chats are not automatically
reclassified from `forked_from_id`, since ordinary forks use that field too.
