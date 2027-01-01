# Completing an unresolved passive receiver extension

Use this procedure only for an existing extension with matching `attempt.json`
and `install-requested.json`, no confirmed refusal or acceptance, and a
retained source and archive. Inspect the original ID first. A verified
installation can already be reconciled by ordinary inspection. If the
slot is empty, the original outcome remains unknown.

The Fleet controller and **an independently installed inspector** must
support receiver completion. The inspector needs an ordinary qualified
installation on the same registered host, a different revision and artifact,
and the very same accepted predecessor. An older inspector cannot run this
command. Never replace the old inbox, alter its receipts or reissue
`receiver install`. The administrative receiver never selects a runtime,
starts a service, or changes the service account's installation.

Keep the six original and inspector identifiers together for all three steps.

```sh
set -- "$RECEIVER_ID" --manifest "$MANIFEST" --review "$REVIEW" \
  --inspector "$INSPECTOR_ID" --inspector-manifest "$INSPECTOR_MANIFEST" \
  --inspector-review "$INSPECTOR_REVIEW"
omnitron --json fleet rollout receiver-completion review "$@"
```

Check the recipient and both imports, the three artifact digests, phase
`reviewed`, `selected=false` and `activationAuthorized=false`. Only after
approval of this exact operation use its separate `data.completion` digest
as `COMPLETION` once.

```sh
omnitron --json fleet rollout receiver-completion complete "$@" --completion "$COMPLETION"
```

After any ambiguous result use only the following read-only host check.
It can recover a missing controller receipt.

```sh
omnitron --json fleet rollout receiver-completion inspect "$@" --completion "$COMPLETION"
```

Fleet verifies the original registration, pinned predecessor, installed
inspector, retained source, archive, vacancy and available storage under
the machine lease. Before dispatch, the independent inspector repeats
the read-only check under that same lease. A missing protocol, conflicting
lease or insufficient space at this check leaves the dispatch unused.
The controller records `completion-requested.json`
before dispatch. The host requires the matching execution guard and an
idle passive runtime registry. It records a separate `issued` intent
under the original inbox ID inside the installation lease, copies from
the verified local source, checks the reserve again and records
`published` only after publication and verification. Fleet independently
checks the published tree and predecessor before recording `completion.json`.

Only a matching `published` record and both successful host and Fleet checks
can settle the completion. The original installation remains `unknown`.
If a process stops between publication and its durable record, the slot,
free space and elapsed time cannot settle the request. Preserve all evidence
and stop. No lease is retired, no stage is reclaimed, and no retry is issued
by inspection.
