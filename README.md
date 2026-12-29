# Care1960 API to PrognoCIS writeback

The input is the JSON output of the Care1960 API. Playwright opens only
PrognoCIS, matches the patient and encounter, and writes HPI, ROS, Physical
Examination, Assessment, and Plan as narrative text. The source browser scraper and note-heading
parser have been removed.

```text
Care1960 POST response (HTTP or captured JSON file)
  -> validate tenant, ATTESTED status, attestation, patient/encounter IDs
  -> map HPI + ROS + Physical Examination + Assessment + Plan
  -> match the exact PrognoCIS patient and encounter
  -> stop on conflicting existing text; save missing sections as a draft
  -> reopen and verify all five sections and draft status
  -> record local verification proof; skip the same verified content on repeats
```

## Setup

```bash
npm ci
cp .env.example .env
cp config/writeback.example.json config/writeback.json
npm run check
```

Set `care1960.orgId` to the expected organization UUID and configure the
PrognoCIS selectors in `config/writeback.json`. The example organization and
response file contain synthetic data. Active configuration, credentials, and
runtime payloads are ignored by Git.

## Docker Compose (container runtime)

The Compose file runs the existing single-container architecture: Node worker,
headless Chromium, and CDP stay inside ONE container (CDP bound to
`127.0.0.1:9223`, never published to the host). It is a single-shot batch job —
`restart: "no"`, no web server, no exposed ports. An external scheduler invokes
the job; nothing runs cron inside the container.

```bash
# 1. Pull the image published by GitHub Actions (ECR login required).
docker compose pull

# 2. Prepare the runtime inputs (neither enters the image):
cp .env.example .env                          # fill in the secrets
cp config/writeback.example.json config/writeback.json  # set orgId + selectors

# 3. Run the production writeback job. The exit status is the job's exit code.
docker compose run --rm writeback
```

- Compose resolves the five declared environment variables from the host or
  local `.env`; Coolify supplies them through its Environment Variables page.
- `config/writeback.json` is mounted read-only at `/app/config/writeback.json`;
  it must exist before starting the container.
- `config/care1960-request.batch.json` supplies the HTTP request body at
  `/app/.runtime/care1960-request.json`. It requests up to one eligible record.
- For container use, set `browser.cdpEndpoint` to `http://127.0.0.1:9223` and
  `browser.headless` to `true` in the private runtime config. Never commit the
  production config. For scheduling inside Coolify, see
  [Coolify scheduling](docs/COOLIFY_SCHEDULING.md).
- `.runtime/` persists in the `writeback_runtime` named volume (browser
  profile, lock/audit/ledger, verification proof) across job runs.
- Hardened image filesystem: the root filesystem is read-only at run time;
  only `/app/.runtime` (named volume), `/tmp`, and `/home/node` (both tmpfs,
  the home mounted uid=1000,gid=1000 for the non-root node user) are writable.
  `no-new-privileges` is enabled, container logs are rotated (json-file
  driver, 10m x 3), and memory/pids are capped from measured runtime values
  (2g, 512). Chromium needs a writable `$HOME` for its crashpad database; if
  the `/home/node` tmpfs had root:root default ownership Chromium would abort
  at startup — it stays owned by uid=1000.
- Logs: `docker compose logs writeback`; status of a finished job:
  `docker compose ps -a`.
- Stop/clean: `docker compose stop` ends the job gracefully (the entrypoint
  stops Chromium); `docker compose down` removes the container and network but
  KEEPS the named volume. `docker compose down -v` also deletes the volume, so
  the browser profile and local verification proof are destroyed — use it only
  deliberately.
- A non-interactive scheduler should add `-T`:
  `docker compose run --rm -T writeback`.

> **Production scheduler transition (planned, NOT active).** The Hermes cron
> job (`care1960-prognocis-clinical-drafts`, installed by
> `scripts/install-hermes-cron.sh`) still runs the host-based wrapper
> (`exec node src/cli.mjs run --config config/writeback.json`). The Docker
> equivalent — `scripts/writeback-wrapper.docker.template.sh` →
> `docker compose run --rm -T writeback` — exists as a template only and is
> not wired into any scheduler. Do NOT switch the scheduler until the manual
> validation checklist in
> [docs/DOCKER_PRODUCTION_TRANSITION.md](docs/DOCKER_PRODUCTION_TRANSITION.md)
> has passed.

## Input from an existing API response

Save the POST response privately as `.runtime/care1960-response.json`. The
default `care1960.input` is `response-file`. Response validation can run before
PrognoCIS selectors or login are configured:

```bash
# Synthetic adapter example; no browser, network, or EHR writes.
npm run validate:response -- --config config/writeback.example.json \
  --response config/care1960-response.example.json

# Validate the actual response using the configured field mappings.
npm run validate:response -- --response .runtime/care1960-response.json

# Validate configuration, then open the matching encounter without filling it.
npm run validate:config
npm run probe -- --response .runtime/care1960-response.json --max-records 1

# Write drafts once automation.writeEnabled and CLINICAL_WRITE_ACK are set.
npm run run -- --response .runtime/care1960-response.json --max-records 1

# Supervised draft writes and read-back, without marking the source written_back.
npm run run -- --config config/writeback.json --max-records 1 --no-acknowledge
```

`run --no-acknowledge` keeps draft/conflict/read-back safeguards and local
verification proof, but never calls the source acknowledgement endpoint, marks
local acknowledgement, or advances the API cursor. A verified replay does not
rewrite the EHR. A later normal run can acknowledge a locally verified draft;
keep this flag on all runs while deliberately withholding acknowledgement.

`--response` selects file input even if the configuration uses HTTP. Relative
paths are resolved from the repository root. Protect captured responses and
request bodies with owner-only permissions because they can contain PHI.

## Direct POST input

Migration `0010` provides this read-only clinical endpoint:

```text
POST http://127.0.0.1:54321/rest/v1/rpc/care1960_get_attested_clinical_records
```

Set `care1960.input` to `http` and use the endpoint for the intended Supabase
instance after applying the migration there. Copy the [request example](config/care1960-request.example.json)
to `.runtime/care1960-request.json` and replace its synthetic identifiers with
the exact patient, encounter, and clinical job to process.

Both credentials are required in `.env`: `SUPABASE_ANON_KEY` supplies the Supabase
instance's gateway anon key in `apikey`; `SUPABASE_TENANT_API_KEY` supplies a
registered, live Care1960 tenant API JWT in `Authorization`. Use credentials
from the same backend instance. There is no fallback between the two.

Each invocation sends the POST once and consumes that response. It does not
retry timeouts, follow redirects, or repeat the POST during writeback checks.
`validate:response` and `probe` also send the POST in HTTP mode. This clinical
RPC reads attested records without updating appointment or export state.

The file source is reread before/after EHR writes. HTTP mode checks the captured
response rather than fetching current upstream state. In normal write mode,
verified drafts are acknowledged through `care1960.markWrittenBackUrl`; local
verification proof allows a later run to recover a failed acknowledgement
without rewriting the EHR.

Use an exact-job request for the first canary. The fetch RPC excludes records
marked `written_back=true`, so a first-page queue request moves on after successful
acknowledgement or failure retirement. Keep `p_limit` within the writer's record
limit. If `care1960.cursorFile` is configured, the cursor advances only after all
selected records are resolved; probe and no-ack runs never advance it.

## Bounded retries

Set `automation.maxRetries: 2`, `runtime.retryLedgerFile` to
`.runtime/writeback-retries.json`, and `care1960.setRetryFailedUrl` to the
same backend's `/rest/v1/rpc/care1960_set_clinical_export_retry_failed` endpoint.
The live configuration and example include these settings. The retry RPC uses
the same gateway key and tenant bearer token as the read and acknowledgement RPCs.

Each job receives an initial attempt and up to two retries across normal HTTP
write runs, one attempt per run. The private retry file persists the count before
EHR processing, including across process restarts; an interrupted attempt counts.
The key includes the organization and scribe job, so note edits do not reset it.
Preserve this file across deployments and use the same exclusive worker lock.
Counts start when this feature is enabled; historical audit failures are not
imported into the budget.

On the third failure, the writer first sets `retry_failed=true` and validates the
returned job/export. It then sets `written_back=true` and records local retirement.
The failed record leaves the queue, allowing subsequent records to proceed. With
a one-record request, the next job is fetched on the next scheduled invocation.
Both flags being true means retries were exhausted; it does not mean the EHR draft
was successfully written. Retired jobs never receive successful verification proof.

If either RPC fails, the exhausted job retries only the retirement RPCs on a later
run, always failure flag first. It never spends another EHR attempt. Successfully
verified drafts recover acknowledgement separately and are not flagged as failed
because their acknowledgement RPC was unavailable. Browser startup, explicit
authentication failures, and source-load validation failures do not consume the
clinical retry budget. Probe, file input, and `--no-acknowledge` do not count attempts
or retire jobs.

The summary's `failed` count is unresolved records; `retryFailed` is records retired
as failures during that invocation. Either count makes the worker exit with status
1, so a retired failure remains visible in cron logs. A resolved page can advance
its cursor even when it includes retired failures. Local retirement also prevents
stale responses from replaying exhausted jobs. Any deliberate manual requeue must
reconcile both upstream flags and the corresponding local retry state while the
worker is stopped.

## Response fields

The adapter accepts one object or an array of at most 100 objects, with a 10 MiB
input limit. Use `care1960.recordsPath` for a nested result and `care1960.fields`
to map field names. See [API configuration and mapping](docs/CARE1960_INTEGRATION.md)
and [the synthetic response](config/care1960-response.example.json).

Migration `0010` returns a root array that matches the default field mappings:
`note.hpi`, `note.ros`, and `note.physical_examination`, with patient, encounter,
and attestation metadata. Use `recordsPath: ""` and `fields: {}`. No eligible
record returns `[]`. The earlier appointment-upsert and HPI-only export APIs
remain separate and cannot supply this writer's clinical input.

The fetch RPC filters `written_back=false` server-side, so `written_back` is
not required in its response. If supplied, it must be `false`. This does not
change the separate writeback acknowledgement validation.

The [SQL-generated fixture](test-support/fixtures/README.md) has passed the API
adapter and synthetic Playwright draft/read-back tests. Deployment, credentials,
and the live PrognoCIS canary still require verification.

## Destination behavior

All five section keys and attestation/identity metadata are required. Following
Care1960 migration `0023`, section values may be strings or null, including blank,
heading-only, or placeholder text such as `Not documented`. The writer preserves
supplied text with its existing outer-whitespace trimming and treats null as an
empty narrative. It never fills missing findings with generated text. Missing keys,
non-string/non-null values, and values exceeding 200,000 UTF-16 units are rejected.
An empty source section leaves an empty EHR field untouched; any different existing
EHR text still stops the record, including when the source is blank or a placeholder.
All five resulting fields and draft status must match on read-back before normal
acknowledgement. Physical assessment maps to Physical Examination, never the
separate Assessment section. No diagnosis
codes, symptom checkboxes, signing, finalization, or claims actions are performed.
Existing different text stops the record. Existing identical text is a no-op.

The example configuration uses `prognocis.noteEntryMode: "dictate-transcribe"`.
It opens **Dictate Transcribe** and selects these exact titles:

| Source narrative | Dictate/Transcribe title |
| --- | --- |
| HPI | HPI General |
| ROS | Review of Systems |
| Physical Examination | Physical Exam |
| Assessment | Assessment General |
| Plan | Assessment Plan |

Each selection must show the matching editor heading (with an optional `Notes`
suffix) and one visible editor in that frame before writing. The writer saves
each section using the existing click-and-confirm flow, checks draft status,
then reopens the same encounter and verifies all five subsections. It skips
identical text and refuses conflicting text. It does not select an HPI complaint
in this mode or change other Dictate/Transcribe titles.

**Live setup is still required.** Screenshots establish the titles, not the DOM
selectors or save endpoint. Capture `dictateTranscribeMenu`,
`dictateTranscribeTitles` (individual title items), `dictateTranscribeHeading`,
`dictateTranscribeField`, and `dictateTranscribeSaveButton` in a logged-in test
encounter. The heading, editor, and section Save button must be in the same
configured content frame. Set `dictateTranscribeUrlPattern` to that frame's URL
and `dictateTranscribeSaveUrlPattern` to its save POST endpoint. Replace the
example's `TODO_CAPTURE_*` values before validation; no production selectors
were inferred from the screenshots. Preserve the current `draftSaveStrategy`,
draft save controls, and status proof when updating the deployed configuration.

Verification ledger entries are scoped by note-entry mode. Prior complaint-route
proof cannot acknowledge a new Dictate/Transcribe write without verifying its
subsections. Already acknowledged source exports are not automatically requeued
or moved, and existing complaint notes are not deleted.

Existing configurations without `noteEntryMode` retain `section-screens` behavior.
For that route, before entering HPI the writer opens the HPI menu and finds the configured
`hpiComplaintName` (`Wellness exam`). With the captured encounter-list selectors,
it matches the exact complaint name, binds its checkbox to the same row's stable
ID, activates the narrative by clicking the name, and ensures that row's
chief-complaint checkbox is checked. Checkbox indexes are not hardcoded, and
other complaint checkboxes are preserved. The lookup is used only when the
complaint is absent. Both the active ID and checkbox are checked again before
filling and saving HPI. Read-back reselects the same complaint to verify the
correct narrative slot. Missing, ambiguous, inactive, or unchecked selection
stops the write. Probe mode never selects a complaint.
See [the Wellness Exam flow](docs/PROGNOCIS_WELLNESS_HPI_FLOW.md).

Draft writes retain the existing configuration gate:

```dotenv
CLINICAL_WRITE_ACK=I_ACKNOWLEDGE_ATTESTED_CLINICAL_DRAFT_WRITES
```

PrognoCIS uses the authenticated Chrome session through localhost CDP, with
noVNC available for login/MFA. Run one configured probe and a supervised draft
canary before scheduling. See [readiness](LIVE_READINESS_CHECKLIST.md),
[architecture](docs/ARCHITECTURE.md), and the
[full Hermes production cron runbook](docs/HERMES_PRODUCTION_CRON_RUNBOOK.md).

In `section-screens` mode, Assessment and Plan use Assessment → Notes and require
both Notes-tab selectors and Assessment page/save URL patterns. Both narratives
are required API keys (text or null) in the version 4 artifact and are included in
its verification hash. Deploy Care1960 migration 0028 before this writer. Legacy
version 3 artifacts are rejected. The writer never edits diagnosis codes or Procedures.

### Queue progress and patient failures

Scheduled HTTP writeback runs maintain a rotating queue cursor (by default,
`runtime.retryLedgerFile + ".cursor.json"`; an explicit `care1960.cursorFile`
overrides it). After a processed page, the next run starts after that page,
including when a patient failed or a status-update RPC failed. An empty page
resets the cursor for a new sweep, so unresolved records are revisited with
their existing bounded retry budget. No-ack runs and probes do not advance it.

If an API record is pending but the local ledger already retired it, the worker
reconciles the failure flags without another EHR write. A pending record with
existing verification proof similarly has its acknowledgement repaired.
Per-patient failures remain ERROR events and summary counts but do not produce
a failing scheduler exit code. Global startup, authentication, source-validation,
and cursor-persistence failures still stop the run and exit nonzero. Review the
audit events for patient outcomes, not just Coolify's task status.

## Email monitoring

`node src/monitor-cli.mjs --config config/writeback.json --loop` runs a read-only
monitor independently of the browser writer. Deploy it as a separate container
using the same image, with `entrypoint: ["node"]` (no Chromium), the writer config
and runtime volume mounted read-only, and a separate writable `/app/.monitor`
volume. It needs the existing tenant API credentials, but no EHR credentials or
write acknowledgement. It never consumes the writer cursor or updates records.

Runtime environment (SMTP secrets must never be committed):

- `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD`: reuse the authorized
  rcmv2 production SMTP configuration. TLS is required; port 465 uses implicit TLS.
- `MONITOR_EMAIL_FROM=noreply@hi.quickintell.com`
- `MONITOR_EMAIL_TO=hp@quickintell.com`
- `MONITOR_STATE_FILE=/app/.monitor/state.json`
- `MONITOR_INTERVAL_SECONDS=300`
- `MONITOR_QUEUE_THRESHOLD=10`
- `MONITOR_SUSTAIN_MINUTES=15`
- `MONITOR_STALE_MINUTES=10`
- `MONITOR_OLDEST_MINUTES=30`

Alerts cover new logged failures (including retry exhaustion), API/audit read
failures, a queue at/above the threshold for 15 continuous minutes, an attested
record older than 30 minutes persisting for 15 minutes, and a waiting queue with
no observed writer activity for 10 minutes. Queue counts include all eligible
pending pages, ignoring the writer's current page/filter. Scans cap at 10,000
records and label capped counts as lower bounds. Clinical text is only transient
in the existing API response; emails/state contain counts, error codes and hashed
record references, not patient names or clinical content.

The monitor checks on startup and every five minutes after each check. New errors
are batched with a 15-minute global email cooldown; a first alert normally arrives
within five minutes, subsequent new errors can wait up to the cooldown plus one
check interval. Duplicate job/error pairs are suppressed for seven days. Retry
exhaustion is a separate escalation. Continuing operational conditions remind
every six hours, and recovery produces a notification. Mail rejection preserves
pending notices for the next check; successful SMTP acceptance is recorded, not
inbox delivery. A crash between SMTP acceptance and state persistence can produce
a duplicate (at-least-once delivery). State survives container replacement.

At first startup, historical audit errors older than 15 minutes are not replayed;
existing queue issues are still evaluated. Failed/retired records are excluded by
the queue API, and their future exhaustion events are reported from the audit.
The monitor is independent of the writer container and scheduler, but cannot send
email if its own host/container or SMTP service is down. SMTP/check failures remain
visible in monitor container logs. Use external infrastructure monitoring for a
host-wide outage. Pending emails resume when SMTP recovers.

Use `--test-email` instead of `--loop` for one explicitly requested delivery test.
No browser opens and no EHR changes occur. Without either flag, one check runs.
The monitor has its own lock and durable state; never share its state directory
between multiple tenants. Changing the monitor's tenant requires a new state volume.

### Container browser mode

The writer entrypoint uses headed Chromium on a private Xvfb display by default.
It allocates a free display, disables X TCP listening, and closes Chromium and
Xvfb when the single-shot run ends. CDP stays on loopback. Passthrough commands
(such as the monitor or `sleep infinity`) do not start a display or browser.
`BROWSER_HEADLESS=true` restores the previous headless startup for rollback.
The `browser.headless` JSON setting does not control a browser launched via CDP.
Keep the scheduler's per-run temporary profile and the persistent verification
and retry ledgers; do not delete the ledgers to recover a browser-access failure.
