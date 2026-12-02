// Datadog CI Visibility + DORA reporting for builds on Cloudflare (Workers
// Builds, Pages) or GitHub Actions, through the official SDK
// (@datadog/datadog-api-client). Copy it next to ci-lib.mjs and ci-run.mjs
// (from cf-cicd-pipeline) in the repo's root scripts/, and add the SDK as a
// dev dependency of each package whose build uses it.
//
// As a ci-run reporter:
//   node scripts/ci-run.mjs --name shop-api --reporter ./dd-ci.mjs --deployment --step ...
//
// From a project script:
//   import { readGitInfo } from './ci-lib.mjs'
//   import { createDdCiClient, reportDoraDeployment } from './dd-ci.mjs'
//   const dd = await createDdCiClient()      // null without DD_API_KEY, so dd?. is a no-op
//   await dd?.pipeline({ uniqueId, name, status: 'running', url, start, git })
//
// The SDK is loaded only when reporting is on, so builds without DD_API_KEY
// never need it installed. Reporting never throws: a Datadog outage must not
// fail a deploy.
//
// Schema rules learned the hard way:
//   - pipeline and stage may be 'running' (no end); job and step may not.
//   - job and step need `end` and `url`; the API rejects them otherwise, even
//     where the SDK types say url is optional.
//   - `url` must be a valid URL. Workers Builds has no build-URL variable, so
//     ci-lib's ciUrl falls back to the commit URL.
//   - git info requires an author email; it's left out when unknown.

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { detectProvider } from './ci-lib.mjs'

// Pinned: an unpinned npx picked up a datadog-ci major whose sourcemap
// discovery changed. Used only for the uploads the SDK doesn't cover.
export const DATADOG_CI = '@datadog/datadog-ci@5.24.1'

const SITE = () => process.env.DD_SITE || process.env.DATADOG_SITE || 'datadoghq.com'

// ── SDK ──────────────────────────────────────────────────────────────────────

/**
 * Loads @datadog/datadog-api-client from the package running the build (its
 * working directory, where Workers Builds runs commands), then from next to
 * this file, so a repo-root scripts/ dir works with per-package installs.
 */
let sdk
async function loadSdk() {
  if (sdk) return sdk
  const name = '@datadog/datadog-api-client'
  for (const base of [join(process.cwd(), 'package.json'), import.meta.url]) {
    try {
      const resolved = createRequire(base).resolve(name)
      const mod = await import(pathToFileURL(resolved).href)
      sdk = mod.default ?? mod
      return sdk
    } catch { /* try the next location */ }
  }
  throw new Error(`${name} isn't installed. Add it as a dev dependency of the package this build runs in.`)
}

function sdkConfiguration(client, apiKey, site) {
  const configuration = client.createConfiguration({ authMethods: { apiKeyAuth: apiKey } })
  configuration.setServerVariables({ site })
  return configuration
}

// ── Errors ───────────────────────────────────────────────────────────────────

/** domain: 'user' (code/config), 'provider' (CI infrastructure) or 'unknown'. */
export function toCiError(err, domain = 'unknown') {
  return {
    domain,
    message: err?.message ?? String(err),
    stack: err?.stack ?? '',
    type: err?.name ?? 'Error',
  }
}

// ── CI Visibility client ─────────────────────────────────────────────────────

const date = t => new Date(t ?? Date.now())

function sdkGit(g) {
  if (!g?.repositoryUrl || !g.sha || !g.authorEmail) return undefined
  return {
    repositoryUrl: g.repositoryUrl,
    sha: g.sha,
    authorEmail: g.authorEmail,
    ...(g.branch && { branch: g.branch }),
    ...(g.tag && { tag: g.tag }),
    ...(g.authorName && { authorName: g.authorName }),
    ...(g.commitMessage && { message: g.commitMessage }),
  }
}

/** Resolves to null without an API key or when the SDK can't be loaded. */
export async function createDdCiClient({ apiKey = process.env.DD_API_KEY, site = SITE(), providerName = detectProvider(), tags = [] } = {}) {
  if (!apiKey) return null
  let api
  try {
    const { client, v2 } = await loadSdk()
    api = new v2.CIVisibilityPipelinesApi(sdkConfiguration(client, apiKey, site))
  } catch (err) {
    console.error(`[dd] reporting off: ${err.message}`)
    return null
  }

  async function send(resource) {
    const label = `${resource.level} "${resource.name}" → ${resource.status}`
    try {
      await api.createCIAppPipelineEvent({ body: { data: { type: 'cipipeline_resource_request', attributes: { providerName, resource } } } })
      console.log(`[dd] ${label}`)
    } catch (err) {
      console.error(`[dd] ${label} rejected: ${err.message}${err.body ? ` ${JSON.stringify(err.body).slice(0, 500)}` : ''}`)
    }
  }

  const common = o => ({
    ...(o.error && { error: o.error }),
    ...((o.tags || tags.length) && { tags: [...tags, ...(o.tags ?? [])] }),
  })

  return {
    /** status: 'running' (no end), or 'success'|'error'|'canceled'|'skipped'|'blocked'. */
    pipeline: o => send({
      level: 'pipeline',
      uniqueId: o.uniqueId,
      name: o.name,
      url: o.url,
      start: date(o.start),
      ...(o.status !== 'running' && { end: date(o.end) }),
      status: o.status,
      partialRetry: o.partialRetry ?? false,
      ...(sdkGit(o.git) && { git: sdkGit(o.git) }),
      ...common(o),
    }),
    stage: o => send({
      level: 'stage',
      id: o.id,
      name: o.name,
      pipelineUniqueId: o.pipelineUniqueId,
      pipelineName: o.pipelineName,
      start: date(o.start),
      ...(o.status !== 'running' && { end: date(o.end) }),
      status: o.status,
      ...(o.url && { url: o.url }),
      ...common(o),
    }),
    /** status: 'success'|'error'|'canceled'|'skipped' (never 'running'). */
    job: o => send({
      level: 'job',
      id: o.id,
      name: o.name,
      pipelineUniqueId: o.pipelineUniqueId,
      pipelineName: o.pipelineName,
      ...(o.stageId && { stageId: o.stageId, stageName: o.stageName }),
      start: date(o.start),
      end: date(o.end),
      status: o.status,
      url: o.url,
      ...common(o),
    }),
    /** status: 'success'|'error' (never 'running'). */
    step: o => send({
      level: 'step',
      id: o.id,
      name: o.name,
      pipelineUniqueId: o.pipelineUniqueId,
      pipelineName: o.pipelineName,
      ...(o.jobId && { jobId: o.jobId, jobName: o.jobName }),
      ...(o.stageId && { stageId: o.stageId, stageName: o.stageName }),
      start: date(o.start),
      end: date(o.end),
      status: o.status,
      url: o.url,
      ...common(o),
    }),
  }
}

// ── DORA ─────────────────────────────────────────────────────────────────────

/**
 * Records a deployment for DORA Metrics. The SDK takes nanosecond timestamps
 * as JS numbers, which round to a few hundred nanoseconds; fine for DORA.
 * Never throws.
 */
export async function reportDoraDeployment({ service, env, version, startedAt, finishedAt, git, apiKey = process.env.DD_API_KEY, site = SITE() }) {
  if (!apiKey) return
  const ns = t => new Date(t).getTime() * 1e6
  try {
    const { client, v2 } = await loadSdk()
    await new v2.DORAMetricsApi(sdkConfiguration(client, apiKey, site)).createDORADeployment({
      body: {
        data: {
          attributes: {
            service,
            env,
            ...(version && { version }),
            startedAt: ns(startedAt),
            finishedAt: ns(finishedAt),
            git: { repositoryUrl: git.repositoryUrl, commitSha: git.sha },
          },
        },
      },
    })
    console.log(`[dd] DORA deployment: ${service} ${env} ${version ?? git.sha.slice(0, 7)}`)
  } catch (err) {
    console.error(`[dd] DORA deployment not recorded: ${err.message}`)
  }
}

// ── datadog-ci uploads (source maps, JUnit, coverage, git metadata) ──────────

function datadogCiEnv(git, apiKey, site) {
  return {
    ...process.env,
    DD_API_KEY: apiKey, DATADOG_API_KEY: apiKey, DD_SITE: site, DATADOG_SITE: site,
    // Cloudflare builds aren't a CI provider datadog-ci detects.
    DD_GIT_REPOSITORY_URL: git.repositoryUrl,
    DD_GIT_COMMIT_SHA: git.sha,
    ...(git.branch && { DD_GIT_BRANCH: git.branch }),
    ...(git.authorName && { DD_GIT_COMMIT_AUTHOR_NAME: git.authorName }),
    ...(git.authorEmail && { DD_GIT_COMMIT_AUTHOR_EMAIL: git.authorEmail }),
    ...(git.commitMessage && { DD_GIT_COMMIT_MESSAGE: git.commitMessage }),
  }
}

function datadogCi(args, { git, apiKey = process.env.DD_API_KEY, site = SITE(), label }) {
  if (!apiKey) return
  const r = spawnSync('npx', ['-y', DATADOG_CI, ...args], { stdio: 'inherit', env: datadogCiEnv(git, apiKey, site) })
  if (r.status !== 0) console.error(`[dd] ${label} failed (non-fatal)`)
}

export const uploadJunitReports = ({ service, paths, ...o }) => datadogCi(['junit', 'upload', '--service', service, ...paths], { ...o, label: 'JUnit upload' })
export const uploadCoverageReports = ({ paths, flags = [], ...o }) => datadogCi(['coverage', 'upload', ...flags.flatMap(f => ['--flags', f]), ...paths], { ...o, label: 'Coverage upload' })
export const reportGitMetadata = o => datadogCi(['git-metadata', 'upload', '--repository-url', o.git.repositoryUrl], { ...o, label: 'git metadata upload' })

/**
 * datadog-ci finds a map only through a `//# sourceMappingURL=` comment.
 * Builds that use `sourcemap: 'hidden'` (and delete maps before deploy) have
 * none, so this stages copies with the comment appended, at the same depth so
 * the maps' relative `sources` still resolve to git-tracked files.
 */
export function stageSourcemaps(dir) {
  const staged = join(dirname(dir), '.sourcemaps-upload')
  rmSync(staged, { recursive: true, force: true })
  mkdirSync(staged)
  let count = 0
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.js') || !existsSync(join(dir, `${name}.map`))) continue
    copyFileSync(join(dir, name), join(staged, name))
    appendFileSync(join(staged, name), `\n//# sourceMappingURL=${name}.map\n`)
    copyFileSync(join(dir, `${name}.map`), join(staged, `${name}.map`))
    count++
  }
  return { dir: staged, count }
}

/** Throws when the build produced no maps, so a broken upload fails loudly. */
export function uploadSourcemaps({ dir, services, version, minifiedPathPrefix, git, apiKey = process.env.DD_API_KEY, site }) {
  if (!apiKey) return
  const staged = stageSourcemaps(dir)
  try {
    if (!staged.count) throw new Error(`No source maps in ${dir}; check the bundler's sourcemap setting.`)
    for (const service of services) {
      datadogCi(['sourcemaps', 'upload', staged.dir, `--service=${service}`, `--release-version=${version}`, `--minified-path-prefix=${minifiedPathPrefix}`, `--repository-url=${git.repositoryUrl}`],
        { git, apiKey, site, label: `source maps (${service})` })
    }
  } finally {
    rmSync(staged.dir, { recursive: true, force: true })
  }
}

// ── ci-run reporter ──────────────────────────────────────────────────────────

/**
 * Maps a ci-run run onto Datadog's pipeline → stage → job → step model, and
 * records a DORA deployment when ci-run is given --deployment and every step
 * passes. Resolves to null (disabled) without DD_API_KEY or the SDK.
 */
export async function createReporter(run) {
  const dd = await createDdCiClient({ tags: [`env:${run.env}`, `service:${run.service}`] })
  if (!dd) return null
  const ids = { pipelineUniqueId: run.id, pipelineName: run.name, url: run.url }
  const stage = { stageId: `${run.id}-stage`, stageName: 'build-deploy' }
  const job = { jobId: `${run.id}-job`, jobName: run.name }
  const err = e => (e ? toCiError(e, 'user') : undefined)
  return {
    env: { DD_ENV: run.env, DD_SERVICE: run.service, DD_VERSION: run.version },
    async start() {
      await dd.pipeline({ uniqueId: run.id, name: run.name, status: 'running', url: run.url, start: run.startedAt, git: run.git })
    },
    async step(s) {
      await dd.step({ id: `${run.id}-step-${s.index}`, name: s.name, status: s.status, start: s.start, end: s.end, error: err(s.error), ...ids, ...job, ...stage })
    },
    async finish(f) {
      if (f.status === 'success' && f.deployment) {
        await reportDoraDeployment({ service: run.service, env: run.env, version: run.version, startedAt: run.startedAt, finishedAt: f.end, git: run.git })
      }
      await dd.job({ id: job.jobId, name: job.jobName, status: f.status, start: run.startedAt, end: f.end, error: err(f.error), ...ids, ...stage })
      await dd.stage({ id: stage.stageId, name: stage.stageName, pipelineUniqueId: run.id, pipelineName: run.name, status: f.status, start: run.startedAt, end: f.end, url: run.url, error: err(f.error) })
      await dd.pipeline({ uniqueId: run.id, name: run.name, status: f.status, url: run.url, start: run.startedAt, end: f.end, git: run.git, error: err(f.error) })
    },
  }
}
