---
name: cf-cicd-datadog
description: Report Cloudflare Workers Builds and Pages builds to Datadog CI Visibility (pipelines, stages, jobs, steps) and DORA Metrics, since Datadog has no native Cloudflare CI integration. Use only when the project already uses Datadog or the user asks for it, to add CI reporting, DORA deployment tracking, source map, JUnit or coverage uploads, or to fix Datadog CI events from a Cloudflare build that are missing, rejected or mislabeled.
---

# Datadog CI Visibility and DORA for Cloudflare builds

This skill is optional. It plugs a Datadog reporter into the build runner from **cf-cicd-pipeline** (`ci-run.mjs`), and adds nothing to a project that doesn't use Datadog. Before adding any of it, confirm the user uses Datadog, and which site (`datadoghq.com`, `us3.datadoghq.com`, `datadoghq.eu`, …).

Datadog detects GitHub Actions natively, but not Cloudflare's builds, so the build reports itself: each `ci-run.mjs` step becomes a Datadog step, under one job, stage and pipeline per build. A successful run started with `--deployment` also records a DORA deployment.

Builds that fail before the deploy command starts (a broken clone or install) don't appear in Datadog. Cloudflare's own check run on the commit still shows them.

GitHub Actions jobs already reach CI Visibility through Datadog's GitHub integration. Don't report them again with this reporter unless that integration isn't installed.

## Set up

1. Copy `ci-run.mjs` and `ci-lib.mjs` (from **cf-cicd-pipeline** `scripts/`) and [scripts/dd-ci.mjs](scripts/dd-ci.mjs) to the repo's root `scripts/`.
2. Add the official SDK as a dev dependency of each package whose build reports, with the project's package manager:

   ```bash
   npm install --save-dev @datadog/datadog-api-client --workspace workers/api
   ```

   The reporter loads it from the package the build runs in (its working directory), then from next to `dd-ci.mjs`. It's loaded only when `DD_API_KEY` is set.
3. Add build variables to each Worker in `cloudflare-builds.json`, under `production` (and `previews` if Previews should report too): `"secrets": ["DD_API_KEY"]` and `"vars": { "DD_SITE": "<site>" }`. Add plain `CLOUDFLARE_ACCOUNT_ID` if event links should open the Workers Build page instead of the commit. Without `DD_API_KEY`, or without the SDK installed, the reporter turns itself off and the steps still run.
4. Add the reporter to the deploy command:

   ```json
   "deploy:cf": "node ../../scripts/ci-run.mjs --name shop-api --only-branch production --require-release-tag --reporter ./dd-ci.mjs --deployment --step 'install=npm ci' --step 'deploy=npx wrangler deploy --var WORKER_VERSION:$DD_VERSION --var GIT_COMMIT_SHA:$GIT_COMMIT_SHA'"
   ```

   The reporter adds `DD_ENV`, `DD_SERVICE` and `DD_VERSION` to the steps' environment, alongside ci-run's `DEPLOY_ENV` and `RELEASE_VERSION`. During early development (no release tags yet), drop `--require-release-tag` and use `--only-branch main`.
5. Push a commit and check **CI Visibility → Pipelines** for a pipeline named after the Worker.

For custom flows (D1 Time Travel bookmarks, source maps, JUnit), write a project script that imports `ci-lib.mjs` and `dd-ci.mjs`. These are exported:

- `createDdCiClient` and `reportDoraDeployment`, through the SDK;
- `uploadSourcemaps`, `uploadJunitReports`, `uploadCoverageReports` and `reportGitMetadata`, through a pinned `@datadog/datadog-ci`, because the SDK has no upload APIs.

## Naming and tagging

- **Pipeline name:** ci-run's `--name`, one per Worker or Pages project. Datadog groups runs by name, so don't put the branch or version in it.
- **Pipeline ID:** the Cloudflare build ID (`WORKERS_CI_BUILD_UUID`), from ci-lib's `runId`. On Actions it's the run ID + attempt + name. Not the commit SHA, which several Workers and retries share.
- **`env`:** ci-run's `--env-map`. The default is the production branch → `production`, `main` → `staging`, everything else → `preview`. If the project's existing Datadog data uses other names, pass `--env-map` so history stays continuous.
- **`version`:** the release tag (`v1.4.2`). Builds that aren't on a release tag report `<last release>-dev+<sha>`, or `0.0.0-dev+<sha>` before the first release. Pass it to the Worker (`--var WORKER_VERSION:$DD_VERSION`) so spans, logs and Error Tracking carry it.

## Gotchas

These came from real rejections and mislabeled data; see [references/event-model.md](references/event-model.md) for the schema:

- **Job/step rules.** Jobs and steps can't be `running`, and they need `end` and a valid `url`. Stages need `end` once they're done, so send them once at completion.
- **Git author email.** The SDK requires it in git info, so the reporter leaves git info out when it isn't known.
- **Pipeline URL.** It must be a URL. Workers Builds has no build-URL variable (`WORKERS_CI_BUILD_URL` doesn't exist), so the default is the commit URL.
- **Branch from the CI variables.** Workers Builds checks out a detached HEAD. ci-lib reads `WORKERS_CI_BRANCH` / `CF_PAGES_BRANCH`, not `git rev-parse`, which returned `HEAD` and mislabeled production deploys as preview.
- **Leaked token.** The `origin` URL embeds a GitHub App token. ci-lib's `cleanRepositoryUrl` strips it before it reaches events.
- **Pin `datadog-ci`.** An unpinned `npx` jumped a major version and silently changed source map discovery. Hidden source maps need the `sourceMappingURL` staging in `stageSourcemaps`.
- **Reporting never fails a deploy.** Every send catches and logs, and ci-run isolates reporter errors. Keep it that way in project scripts.
