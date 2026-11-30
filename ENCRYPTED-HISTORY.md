# Encrypted history across identity switches

Validated candidate, 2026-11-14. Deployed to Apricity with backend SHA-256
`82976BF9775F6DF05B71B3541ACE808F2376201045BF1FE6560933DA389537CD`.
The local Desktop installation is unchanged; no general release has been published.

The reported `invalid_encrypted_content` / reasoning hydration error occurred after
an identity switch. The saved item ID and ciphertext were intact; this does not
establish that the panel rewrote either field. Ciphertext remains opaque to the
panel and cannot be decrypted or re-signed for another service/account.

## Request boundary

Patch 0011 records ciphertext fingerprints, original item IDs/types and the
previous replay scope when an identity changes. A scope conservatively includes
the profile reference, provider ID and expected official account/user. Different
profile aliases are not assumed interchangeable. Legacy ciphertext has unknown
provenance until a managed boundary; unknown provenance is incompatible with a
new identity. Existing rollout files are never rewritten.

The model client filters only its outbound request copy. Compatible ciphertext
keeps its exact ID and payload. Incompatible reasoning contributes its visible
summary as an assistant message; hidden reasoning is never converted to text.
Messages and tool calls retain visible payloads and call IDs while incompatible
encrypted fields are omitted. Newly produced ciphertext in the current runtime
is retained. Returning to a recorded scope preserves its original ciphertext.

Opaque compaction or encrypted-only tool arguments cause an explicit
`encrypted_history_requires_handoff` error. Nothing silently drops that context.
A conflicting ciphertext/item-ID pair causes `encrypted_history_item_mismatch`.
The native forced-switch path checks the current model window before terminating
work, and checks again at the actual switch boundary. Completed-child cleanup
retains its existing behavior. Unloaded chats use the ordinary resume context
reader (legacy rollout or paginated model context), including compaction
replacement histories. They never require a full paginated-history read or a
valid credential for the previous identity. A visible context handoff is currently manual;
automatic reconstruction of opaque compaction is not implemented.

Replay state is written atomically to revision-scoped files under
`session-identities/replay` before committing the binding. The binding JSON schema
is unchanged so earlier backends can still read it. Resume and fork paths restore
the policy; rollback restores the previous revision. Sidecars contain fingerprints
and provenance only, never plaintext keys or ciphertext payloads. Old backends do
not enforce this new policy. Reverting a deployment therefore reverts protection.

## Panel evidence

The session list now inventories distinct ciphertext fingerprints from each
catalog row's current rollout file in a background queue. Details show reasoning,
opaque compaction, encrypted tool arguments and other encrypted items. Compaction
replacement histories are included; duplicate fingerprints within one category
are counted once. The panel never receives ciphertext or original item IDs.
Scanning is read only, bounded to 256 MiB / 300,000 records / 10 seconds per file,
and confined to the current Codex home. Missing files, unsupported locators and
partial reads remain unavailable/unknown/partial. A manual rescan handles appends
whose catalog timestamp has not changed. This inventory can include old context
and cannot establish the active model window or complete paginated-store state.

Apricity's deployment on 2026-11-14 includes this inventory, the status UI and
native patch 0011. Local Node tests: 129 passing. Isolated panel tests on Apricity:
21 passing. Native loopback tests on both machines passed for legacy and paginated
history, including restart, forks, returning to the source, and rejection of
opaque checkpoints for ordinary, forced and unloaded switches. Seven existing
native regression cases and real code-mode/nested-shell execution also passed.

After restarting the main Apricity backend (PID 280724), three real provider
requests in an isolated home verified official -> NoeMatrix -> official. All
returned HTTP 200 and retained the synthetic context marker. The first official
response produced real encrypted reasoning; the NoeMatrix request omitted that
ciphertext; returning to the official identity replayed its original ciphertext
successfully. Relays checked actual credentials and the official account header.
Production auth-file hashes were unchanged and production chats were not used.
This validates that provider pair and ordinary reasoning replay, not every API
gateway/account combination or opaque-compaction handoff.

Identity loading and successful model inference are separate signals. The bridge
emits one sanitized output-observed event per turn, without assistant text. A
completed turn can be shown as successful only after output was observed and
native identity reads at start/end match the same runtime and binding revision.
Failed turns are displayed separately, including an encrypted-history category.
Empty turns, old-runtime events and stale binding acknowledgements cannot prove
success. Evidence is intentionally ephemeral: restarting the panel resets it to
unverified rather than presenting historical success as current evidence. This
confirms successful model output, not server-side billing attribution.

## Validation and release gate

Run the Node suite normally. For the native policy, the protocol integration test
includes the production module against actual wire types, without a model call:

```powershell
cargo +1.95.0 test -p codex-protocol --test identity_replay_boundary
cargo +1.95.0 check -p codex-app-server --no-default-features
node test/patch-replay-smoke.mjs <upstream> <new-report-directory>
```

Before a general release, complete the remaining Desktop/update/rollback checks
and provider combinations on supported versions. Do not use an actively training
chat as a fixture. The source manifest stays `productionReady: false` for this
Apricity candidate; its narrowly scoped validation is recorded above.

## Reviewed visible context handoff (patch 0014)

The panel offers **交接上下文并切换…** after an opaque-compaction rejection.
It previews editable excerpts from the current saved rollout's user/assistant
response text (up to 16 recent messages, bounded long-message excerpts). It never
extracts hidden reasoning, encrypted payloads, tool arguments or auth files.
This draft is explicitly incomplete, not a reconstruction or decrypted summary;
the user must review and supplement the task, decisions and source files.
No model call or quota on the previous identity is required to create it.

Confirmation binds a one-use, five-minute ticket to the selected thread, native
PID, desired identity/revision and a native digest of the current model window.
The native backend requires a loaded idle persisted root and checks the exact
context digest again before switching. Running work is not forcibly stopped.
Changes to history or identity require a fresh preview. Encrypted-only tool
arguments and ciphertext/item-ID mismatches remain blocked.

Only the outbound request replaces incompatible opaque checkpoints with the
reviewed visible handoff. Recent visible messages and tool pairing are retained.
Original rollout history is never rewritten. The reviewed text is stored locally
in the revision-scoped replay sidecar, inherited on resume/fork, and can be replayed
across later identity switches. Known compatible original ciphertext is retained.
Older binaries without this sidecar schema cannot safely read handoff-enabled
bindings; do not downgrade an active handoff chat without restoring its earlier
binding and matching sidecar backup. Failed runtime replacement uses the existing
transactional rollback and preserves the prior policy.
