# Workers Builds API (Worker Previews model)

Base: `https://api.cloudflare.com/client/v4/accounts/{account_id}`. Reference: [Builds API guide](https://developers.cloudflare.com/workers/ci-cd/builds/api-reference/), [Workers Builds API](https://developers.cloudflare.com/api/resources/workers_builds/). `cf-builds.mjs` wraps the calls below.

## Tokens

- **API token for these calls:** user-owned (My Profile → API Tokens), with Account → Workers Builds Configuration: Edit and Workers Scripts: Read. Add Pages: Edit for Pages projects. Account-owned tokens return `Invalid token`.
- **Build token:** what a build deploys with (`build_token_uuid`). List with `GET /builds/tokens`. The auto-created one has Workers Scripts, KV and R2 edit, plus Workers Routes edit on all zones. Narrow it if needed, and reuse one build token per Worker.

## Identity

The Builds API identifies a Worker by its **tag** (`script_tag`), not its name: `GET /workers/scripts` returns `{ id: <name>, tag }`. The Worker must already exist, so deploy it once with Wrangler before connecting Builds. The Cloudflare GitHub App must be installed on the account or org; that's a one-time dashboard step (any Worker → Settings → Builds → Connect).

## Build configuration

| Call | Use |
|---|---|
| `POST /builds/workers` | Connect a Worker: `script_tag`, `git_repository` (`provider_type`, numeric `provider_account_id` and `repo_id` from `api.github.com/repos/<owner>/<repo>`, `provider_account_name`, `repo_name`, `branch` = production branch), `production_settings`, `previews_enabled`, `previews_base_config` |
| `GET /builds/workers/{tag}` | Current configuration. Plain build variable values are included; secret values are omitted (404 when the Worker isn't connected) |
| `PATCH /builds/workers/{tag}` | Send only what changes. `{"git_repository": {"branch": "production"}}` moves the production branch. `{"previews_enabled": true}` turns Previews on. A build variable set to `null` is deleted. `?patch_existing_previews=true` also updates existing Previews, not only new ones |

`production_settings` and `previews_base_config` take the same fields:

```json
{
  "build_command": "npm run build",
  "deploy_command": "npx wrangler deploy",
  "build_token_uuid": "<build token>",
  "root_directory": "workers/api",
  "path_includes": ["workers/api/*", "packages/*"],
  "path_excludes": ["*.md"],
  "build_caching_enabled": true,
  "environment_variables": { "NODE_ENV": { "value": "production", "is_secret": false } }
}
```

For `previews_base_config`, `deploy_command` is the Preview command (default `npx wrangler preview`). Custom commands must still call `wrangler preview` (or `cf previews deploy`), or Workers Builds can't report the Preview URL. Build variables are build-time only; runtime settings for Previews are the Wrangler `previews` block and `wrangler preview base-config secret put`.

Workers connected before Worker Previews use legacy branch builds until they're switched in the dashboard (Settings → Builds → Set up Worker Previews). The switch can't be undone. Until then, `previews_base_config` updates the legacy settings.

## Previews

| Call | Use |
|---|---|
| `GET /builds/workers/{tag}/previews` | `preview_id`, `branch`, `auto_build` (pushes build it), `auto_delete` (deleting the branch deletes it) |
| `GET/PATCH /builds/workers/{tag}/previews/{preview_id}` | Read or change one Preview: `auto_build`, `auto_delete`, `settings` |
| `POST /builds/workers/{tag}/previews/{preview_id}/builds` | Build that Preview now, `{"branch": "<branch>"}`. It runs even when `auto_build` is off |

A Preview is created by the first push to a branch while Previews are on. Limits: 100 Previews per Worker (Free) or 500 (Paid), and 100 deployments per Preview. The least recently deployed is deleted when a limit is hit.

## Builds

| Action | Call |
|---|---|
| Start a production build without a push | A Deploy Hook (`POST /builds/workers/{script_name}/deploy_hooks` to create one, then `POST https://api.cloudflare.com/client/v4/workers/builds/deploy_hooks/{uuid}`, no auth header: the URL is the secret). It builds a branch, not a commit. Idempotent while the previous build is queued; 10/min per Worker |
| One build | `GET /builds/builds/{build_uuid}`: `status`, `build_outcome` (`success`, `fail`, `skipped`, `cancelled`, `terminated`), `build_trigger_metadata` (branch, commit_hash, build_trigger_source), `preview_url`, `pull_request` |
| A Worker's builds | `GET /builds/workers/{tag}/builds` (90-day retention) |
| Logs | `GET /builds/builds/{build_uuid}/logs` (cursor-paginated) |
| Cancel | `PUT /builds/builds/{build_uuid}/cancel` |
| Minutes | `GET /builds/account/limits` → `has_reached_build_minutes_limit`, `build_minutes_refresh_on` (no remaining count) |
| Commit serving traffic | `GET /workers/scripts/{name}/deployments` → `deployments[0].versions[]` (version_id, percentage), then `GET /builds/builds?version_ids=a,b` (≤20) → `builds[version_id].build_trigger_metadata.commit_hash`. Versions uploaded outside Builds have no record |

## Default variables inside a build

`CI=true`, `WORKERS_CI=1`, `WORKERS_CI_BUILD_UUID`, `WORKERS_CI_COMMIT_SHA`, `WORKERS_CI_BRANCH`. They can be overridden in build variables. There's no build-URL or account-ID variable: add `CLOUDFLARE_ACCOUNT_ID` as a plain build variable if a script builds dashboard links.

## Events

Workers Builds publishes `cf.workersBuilds.worker.build.{started,succeeded,failed,canceled}` to a Queue through [event subscriptions](https://developers.cloudflare.com/workers/ci-cd/builds/event-subscriptions/). The payload has `buildUuid`, `status`, `buildOutcome`, timestamps and `buildTriggerMetadata` (branch, commitHash, author, commands, repo). Cloudflare's [notifications template](https://github.com/cloudflare/templates/tree/main/workers-builds-notifications-template) posts these to Slack, Discord or a webhook.

## `cf` CLI equivalents

`cf builds workers get <tag>`, `cf builds workers edit <tag> --production-settings-build-command …`, `cf builds versions get --version-ids …`, `cf workers deployments list --worker <name>`. Load the **cloudflare:cf-cli** skill, and run `cf cli search "<task>"` before using one.
