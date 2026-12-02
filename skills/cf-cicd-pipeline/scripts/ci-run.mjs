#!/usr/bin/env node
// ci-run: run a Workers Builds, Pages or Actions build as named steps, with an
// optional production guard and optional reporters. Use it as the Workers
// Builds deploy command (and set the build command empty, or to `true`, so
// nothing deploys twice).
//
//   node scripts/ci-run.mjs --name shop-api \
//     --only-branch production --require-release-tag \
//     --step 'install=npm ci' \
//     --step 'migrate=npx wrangler d1 migrations apply DB --remote' \
//     --step 'deploy=npx wrangler deploy --var WORKER_VERSION:$RELEASE_VERSION'
//
// Options:
//   --name <name>            the Worker or project this run is for (required)
//   --service <name>         service name passed to reporters (default: --name)
//   --step 'label=command'   repeatable; run in order through a shell, stop at the first failure
//   --env-map a=b,c=d        branch → environment (default production=production,main=staging; others: preview)
//   --only-branch <b>        exit 0 without running anything on other branches (repeatable)
//   --require-release-tag    exit 1 unless the commit has a vX.Y.Z tag (ALLOW_UNTAGGED_PRODUCTION_DEPLOY=1 overrides)
//   --deployment             tell reporters this run is a deployment (e.g. for DORA)
//   --reporter <module>      repeatable; a module exporting createReporter(run), resolved
//                            relative to this script (e.g. ./dd-ci.mjs from cf-cicd-datadog)
// Reporters may read their own extra flags from run.args.
//
// Steps get: DEPLOY_ENV, RELEASE_VERSION (the release tag, else
// <last release>-dev+<sha>, or 0.0.0-dev+<sha> before the first release),
// GIT_COMMIT_SHA, GIT_BRANCH, GIT_REPOSITORY_URL (token stripped), NO_COLOR=1,
// plus any variables a reporter adds.
//
// Early development (no releases yet): leave out --require-release-tag and let
// the production branch be main. Add the flag when the project switches to
// tag releases.
//
// Reporter contract: createReporter(run) returns (or resolves to) null (disabled) or
//   { env?, start?(), step?({ index, name, status, start, end, error }), finish?({ status, end, error, deployment }) }
// where run = { name, service, env, version, git, id, url, startedAt, args }.
// Reporter failures are logged and never fail the run.

import { spawnSync } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readGitInfo, resolveDeployEnv, versionFor, assertReleasedCommit, ciUrl, runId } from './ci-lib.mjs'

const argv = process.argv.slice(2)
const args = { step: [], 'only-branch': [], reporter: [] }
for (let i = 0; i < argv.length; i++) {
  if (!argv[i].startsWith('--')) continue
  const key = argv[i].slice(2)
  const next = argv[i + 1]
  let value = true
  if (next !== undefined && !next.startsWith('--')) {
    value = next
    i++
  }
  if (Array.isArray(args[key])) args[key].push(value)
  else args[key] = value
}
if (!args.name || args.name === true) { console.error('ci-run: --name is required'); process.exit(1) }
if (!args.step.length) { console.error('ci-run: give at least one --step "label=command"'); process.exit(1) }

const P = `[${args.name}]`
const startedAt = new Date().toISOString()
const git = readGitInfo()
const envMap = Object.fromEntries(String(args['env-map'] ?? 'production=production,main=staging').split(',').map(p => p.split('=')))
const env = resolveDeployEnv(git.branch, envMap)

if (args['only-branch'].length) {
  if (!git.branch) {
    console.error(`${P} Can't tell which branch this build is for (WORKERS_CI_BRANCH unset). Refusing to guess.`)
    process.exit(1)
  }
  if (!args['only-branch'].includes(git.branch)) {
    console.log(`${P} Branch ${git.branch} deploys nothing here (only ${args['only-branch'].join(', ')}).`)
    process.exit(0)
  }
}

const version = args['require-release-tag']
  ? (assertReleasedCommit(git.sha, P) ?? versionFor(git.sha))
  : versionFor(git.sha)

const run = {
  name: args.name,
  service: args.service ?? args.name,
  env,
  version,
  git,
  id: runId(args.name, git),
  url: ciUrl(git, { worker: args.name }),
  startedAt,
  args,
}

// Reporters are optional and isolated: a broken one is logged and skipped.
const reporters = []
for (const spec of args.reporter) {
  try {
    const url = isAbsolute(spec) ? pathToFileURL(spec) : new URL(spec, import.meta.url)
    const r = await (await import(url.href)).createReporter?.(run)
    if (r) reporters.push({ spec, ...r })
    else console.log(`${P} reporter ${spec} is disabled (missing configuration).`)
  } catch (err) {
    console.error(`${P} reporter ${spec} failed to load: ${err.message}`)
  }
}
async function notify(hook, payload) {
  for (const r of reporters) {
    if (!r[hook]) continue
    try { await r[hook](payload) } catch (err) { console.error(`${P} reporter ${r.spec} ${hook} failed: ${err.message}`) }
  }
}

console.log(`${P} sha=${git.sha} branch=${git.branch || '?'} env=${env} version=${version}${reporters.length ? ` reporters=${reporters.map(r => r.spec).join(',')}` : ''}`)

const stepEnv = {
  ...process.env,
  NO_COLOR: '1', FORCE_COLOR: '0',
  DEPLOY_ENV: env, RELEASE_VERSION: version,
  GIT_COMMIT_SHA: git.sha, GIT_BRANCH: git.branch, GIT_REPOSITORY_URL: git.repositoryUrl,
  ...Object.assign({}, ...reporters.map(r => r.env ?? {})),
}

await notify('start')

let failure = null
let index = 0
for (const spec of args.step) {
  const eq = spec.indexOf('=')
  const [label, cmd] = eq > 0 ? [spec.slice(0, eq), spec.slice(eq + 1)] : [spec.split(/\s+/)[0], spec]
  const start = new Date().toISOString()
  console.log(`${P} > ${label}: ${cmd}`)
  const r = spawnSync(cmd, { stdio: 'inherit', shell: true, env: stepEnv })
  const ok = r.status === 0
  if (!ok) failure = Object.assign(new Error(`${label} failed (exit ${r.status ?? r.signal}): ${cmd}`), { code: r.status ?? 1 })
  await notify('step', { index: ++index, name: label, status: ok ? 'success' : 'error', start, end: new Date().toISOString(), error: ok ? undefined : failure })
  if (!ok) break
}

await notify('finish', { status: failure ? 'error' : 'success', end: new Date().toISOString(), error: failure ?? undefined, deployment: !!args.deployment })

if (failure) {
  console.error(`${P} ${failure.message}`)
  process.exit(failure.code || 1)
}
console.log(`${P} done (${version}).`)
