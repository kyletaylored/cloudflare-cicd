# Datadog CI pipeline and DORA payloads

Docs: [Custom pipelines API](https://docs.datadoghq.com/continuous_integration/pipelines/custom/), [Send CI pipeline event](https://docs.datadoghq.com/api/latest/ci-visibility-pipelines/#send-pipeline-event), [DORA deployment API](https://docs.datadoghq.com/api/latest/dora-metrics/). If a field is rejected, check the current API reference: these schemas get new fields over time.

`dd-ci.mjs` sends these through the official SDK, which takes camelCase field names (`uniqueId`, `pipelineUniqueId`, `repositoryUrl`, …) and serializes them to the snake_case wire format below.

## CI pipeline event

`POST https://api.<DD_SITE>/api/v2/ci/pipeline`, header `DD-API-KEY`. One resource per request:

```json
{
  "data": {
    "type": "cipipeline_resource_request",
    "attributes": {
      "provider_name": "cloudflare-workers",
      "resource": { "level": "pipeline", "...": "..." }
    }
  }
}
```

| Level | Required | Status values | Notes |
|---|---|---|---|
| `pipeline` | `unique_id`, `name`, `url`, `start`, `status`, `partial_retry`; `end` unless running | `running`, `success`, `error`, `canceled`, `skipped`, `blocked` | Send `running` at start and the final status at the end with the same `unique_id`. `git` goes here |
| `stage` | `id`, `name`, `pipeline_unique_id`, `pipeline_name`, `start`, `end`, `status` | `success`, `error`, `canceled`, `skipped` | Send once, at completion |
| `job` | `id`, `name`, `pipeline_unique_id`, `pipeline_name`, `start`, `end`, `status`, `url` | `success`, `error`, `canceled`, `skipped` | Optional `stage_id`/`stage_name`. Without at least one job, the Jobs tab is empty |
| `step` | `id`, `name`, `pipeline_unique_id`, `pipeline_name`, `start`, `end`, `status`, `url` | `success`, `error` | `url` is required in practice even though the SDK types mark it optional. Optional `job_id`/`job_name`, `stage_id`/`stage_name` |

Common optional fields: `error: { domain: "user"|"provider"|"unknown", type, message, stack }`, `tags: ["key:value"]`, `parameters`, `metrics`.

`git` (pipeline): `repository_url`, `sha`, `branch` or `tag`, `author_email`, `author_name`, `message`. Datadog links pipelines to commits and PRs through `repository_url` + `sha`. Use the clean `https://github.com/<owner>/<repo>` form.

Timestamps are ISO 8601 strings.

## DORA deployment

`POST https://api.<DD_SITE>/api/v2/dora/deployment`, header `DD-API-KEY`:

```json
{
  "data": {
    "attributes": {
      "service": "shop-api",
      "env": "production",
      "version": "v1.4.2",
      "started_at": 1764547200000000000,
      "finished_at": 1764547260000000000,
      "git": { "repository_url": "https://github.com/acme/shop", "commit_sha": "<40-char sha>" }
    }
  }
}
```

- `started_at` / `finished_at` are integer **nanoseconds**. The SDK takes them as JS numbers, which round to a few hundred nanoseconds; fine for DORA.
- `git` is what lets DORA compute change lead time (commit → deploy). It needs the commits to be known to Datadog: the GitHub integration, or `datadog-ci git-metadata upload`.
- Report production deploys (and staging, if the team tracks it as its own env). Don't report preview builds.
- Change failure rate and time to restore come from incidents or failure events linked to the service. Report rollbacks as a new deployment of the older version.

