# Deployment handoff: chat ownership, decision-log scope, left-out requirements, in-app administrators (2026-12-18)

For whoever deploys this release with the Helm chart (`deploy/helm/req2ado`). It covers what changes in the cluster, what to set (nothing new), in what
order, how to name the first administrator and add more, how to check it, and how to go back.

**This release ships together with PR #81** (`docs/deployment-handoff-2026-12-18-customer-links.md`). Both merged to `main` within a minute
of each other, so the next published images carry both. Follow the combined order in that file's "Order of the release"; the steps below are
this release's part of it.

## What this release changes

| Change | Who notices | Effect |
|---|---|---|
| **SEC-01: item chat is the job owner's only** | Nobody in normal use | Another user gets 404 on a job's chat routes; a chat socket for someone else's job is closed (1008). Before, a job id was enough to read and use another user's item chat. |
| **SEC-02: duplicate decision log is scoped** | Whoever exports `GET /api/dedup/decisions` | Each user sees the decisions of their own jobs. Only administrators see everyone's. With no administrator, nobody does. |
| **F-HF4: a coded requirement the model left out is reported** | Reviewers | Such a unit is now a write-blocking warning (the existing "requirement not an item" warning), instead of silently missing. Expect a few more warnings on files with traceability matrices or other coded rows that are not requirements. |
| **In-app administrators** | Administrators | Administrators are picked in the app, under **Profile and connections > Administrators**. No email or user id goes into the Helm values. |

## Images

| Image | Why it changes | Must ship with |
|---|---|---|
| `req2ado-orchestrator` (also runs the pipeline worker and the migrate job) | chat ownership, decision-log scope, administrators, migration | frontend |
| `req2ado-frontend` | the Administrators section in Settings | orchestrator (an older orchestrator has no `/admins` routes; the section then stays hidden) |
| `req2ado-ingestion` | the left-out requirement warning (F-HF4) | – |

`req2ado-postgres` and `req2ado-valkey` do not change. #80 alone does not change `req2ado-mcp-ado-server`, but #81 does, so the joint release
ships all four images. CI bumps each a patch version. The bump is chosen from the commit messages, not the branch name; see #81's hand-off for the
expected tags. Set the tags CI actually publishes in the release's override file.

## Database migration

- One new migration: `orchestrator/prisma/migrations/20261218090000_app_users_and_admins`. It runs from the existing Helm hook
  `templates/migrate-job.yaml` (pre-install, pre-upgrade) before the new pods start.
- Additive only:
  - new table `AppUser` (one row per person who has signed in: ADO identity id, display name, email, first and last sign-in, administrator flag);
  - new table `AdminChange` (who made someone an administrator or removed them, when, and how);
  - `AppUser` is filled once from the existing `Session` rows, so everyone who has signed in before appears in the list at once.
- **Backward compatible:** the previous orchestrator ignores the new tables. No down-migration is needed.
- **Data note:** `AppUser` keeps people's names and emails for as long as the deployment runs. That is the same data `Session` already holds;
  sessions expire, `AppUser` rows do not.

## Configuration

**No new value is required, and no value needs a person's email or id.**

| Key | Status | Action |
|---|---|---|
| `CREDENTIAL_ENC_KEY` (secret) | Existing, unchanged | None. The first administrator's claim code is derived from it, so it needs no new secret and no storage. Rotating the key changes the code. |
| `REQ2ADO_ADMIN_USER_IDS` | Optional, older | **Do not add it.** If a deployment already sets it, those ids stay administrators and show as "Set by the server". |
| `REQ2ADO_KB_ADMIN_EMAILS` | Optional, older | **Do not add it.** If already set, those emails stay administrators ("Set by the server"). Removing it later is the only way to un-admin them. |
| everything else | Unchanged | None. |

If production already sets either older list, the deployment already has an administrator, and no claim code is written (see below).

## Order of the release

1. CI passes on `main`, and publish bumps and publishes the images (all four, with #81).
2. Transfer the images to the target registry as usual.
3. Set the image tags in the release's override file. From this release nothing else in the values changes; #81 adds `GRADING_TRACE`.
4. `helm upgrade <release> deploy/helm/req2ado -f <overrides>`. Check the migrate hook:
   `kubectl logs -l app=<fullname>-migrate --tail=20` ends with "All migrations have been successfully applied".
5. Wait for the rollouts: `kubectl rollout status deploy/<fullname>-app` and `kubectl rollout status deploy/<fullname>-ingestion`
   (use the names `kubectl get deploy` shows).
6. Name the first administrator (next section).
7. Run the smoke test.

## The first administrator

While the deployment has no administrator, the orchestrator writes one line to its log each time it starts:

```
req2ado has no administrator yet. Sign in, open Profile and connections, and enter this code under Administrators: XXXX-XXXX-XXXX
```

1. Read it (PowerShell):
   ```powershell
   kubectl logs deploy/<fullname>-app -c orchestrator | Select-String "no administrator yet"
   ```
   If the pod restarted since, the line is in the current log again: it is written at every start until someone claims it.
2. Sign in to req2ado as the person who should be the first administrator.
3. Open **Profile and connections**. The **Administrators** section asks for a claim code. Enter it and choose **Become administrator**.
4. The section turns into the list of everyone who has signed in.

The code works only while there is no administrator; after the first claim it is refused. Until then, treat the log line like a password:
anyone who can read the orchestrator's log and sign in could claim it. If the logs are shipped to a central log store, claim it right after the
release. A wrong code is refused (403), and the claim route allows five tries a minute.

## Adding and removing administrators

In **Profile and connections > Administrators** (only administrators see the list):

- Everyone who has signed in to req2ado is listed, with their email and last sign-in. **Find a person** searches by name or email.
- Switch **Administrator** on or off for a person. It takes effect on that person's next request; no restart and no deployment change.
- Someone who has never signed in is not on the list yet: ask them to sign in once, then reload the page.
- Two entries with the same name are two ADO identities (for example an older identity of the same person). Those rows also show a short
  technical ID; it matches the one on that person's Profile card.
- The last administrator cannot be switched off. Make someone else an administrator first.
- People named by the older settings show **Set by the server** and cannot be switched here.
- Every change is recorded in the `AdminChange` table (who changed whom, on or off, and when).

What an administrator can do:

- change the duplicate threshold. Until the deployment has its first administrator, every signed-in user can, as before. After that, only
  administrators can; others see it read-only.
- read every user's duplicate decisions (`GET /api/dedup/decisions`, for threshold tuning). Others see their own jobs' only.
- add to, remove from and change the rubric of the organisation knowledge base (when `ORG_KB_ENABLED` is on).

## Smoke test

1. The migrate job succeeded: the tables `AppUser` and `AdminChange` exist, and `AppUser` has one row per person who had signed in.
2. The orchestrator log has either the claim line, or no claim line because an older admin setting is set.
3. Claim the first administrator (above). The Administrators list appears, and the duplicate threshold is editable for that person.
4. Make a second person an administrator, then switch them off again. Each shows a confirmation, and `AdminChange` has two rows.
5. As a non-administrator: the Administrators section is not shown, and the duplicate threshold is read-only with the reason.
6. Item chat still works for the job's owner: open an item in Review, send one chat message, get a reply.
7. `GET /api/dedup/decisions` as a non-administrator returns only that user's jobs' rows.
8. One small job reaches Review as before.

## Rollback

1. `helm rollback <release> <previous revision>`. The migrate hook does not run on rollback; the previous images ignore the new tables.
2. After a rollback, admin rights fall back to what the previous release did: the older settings only. With neither set, the duplicate threshold is
   open to everyone again, and the decision log and organisation knowledge base are closed.
3. A later upgrade is safe: the migration is recorded as applied, the tables keep their rows, and administrators picked before the rollback are
   administrators again.

## New refusals

| Code | Where | Meaning | What to do |
|---|---|---|---|
| 404 | chat routes, `/admins/users` | The job is not yours, or you are not an administrator. | Nothing; this is the intended answer. |
| `last_admin` (409) | Administrators | Switching off the only administrator. | Make someone else an administrator first. |
| `admin_set_by_server` (409) | Administrators | The person is named by an older server setting. | Change the setting, if at all. |
| `user_not_found` (404) | Administrators | The person has not signed in yet. | Ask them to sign in once. |
| `claim_closed` (409) | Claim | An administrator already exists. | Ask an administrator to add you. |
| `claim_code_wrong` (403) | Claim | The code does not match the log line. | Copy it again from the current log. |

## Verified, and not verified

- Verified locally:
  - all four test suites pass;
  - the migration applied and filled `AppUser` from the sessions;
  - with a real signed-in session, the Administrators list showed at 1440 px, and switching a person on and off saved and wrote `AdminChange`.
- Not verified on a live screen: the claim flow. The local deployment already had an administrator through an older setting. The claim is
  covered by unit tests.
- Not verified live: a second user reading another user's chat. That needs two signed-in users; covered by unit tests.
