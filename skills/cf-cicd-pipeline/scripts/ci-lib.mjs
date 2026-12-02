// Shared helpers for build and deploy scripts that run on Workers Builds,
// Pages or GitHub Actions: git metadata, release tags, environment names and
// links. Zero dependencies (Node 18+); keep it at the repo root's scripts/ so
// every package can import it.

import { spawnSync } from 'node:child_process'

const git = (...args) => spawnSync('git', args, { encoding: 'utf8' }).stdout?.trim() ?? ''

/**
 * Normalizes a remote to https://<host>/<owner>/<repo>. Workers Builds clones
 * with a GitHub App installation token in the URL (https://x:ghs_…@github.com/…);
 * left in, it ends up in vars, logs and telemetry.
 */
export function cleanRepositoryUrl(url) {
  let out = url.trim().replace(/^git@([^:]+):/, 'https://$1/')
  try {
    const u = new URL(out)
    u.username = ''
    u.password = ''
    out = u.toString()
  } catch {
    out = out.replace(/\/\/[^/@]*@/, '//')
  }
  return out.replace(/\/$/, '').replace(/\.git$/, '')
}

/** Which CI this is running on, from the variables each one injects. */
export function detectProvider() {
  if (process.env.WORKERS_CI === '1') return 'cloudflare-workers'
  if (process.env.CF_PAGES === '1') return 'cloudflare-pages'
  if (process.env.GITHUB_ACTIONS === 'true') return 'github-actions'
  return 'local'
}

/**
 * Commit, branch and author for this build. Workers Builds and Pages check
 * out a detached HEAD in a shallow clone, so the branch comes from the
 * injected variables: `git rev-parse --abbrev-ref HEAD` returns the literal
 * "HEAD" there.
 */
export function readGitInfo(sha) {
  const e = process.env
  const resolvedSha = sha || e.WORKERS_CI_COMMIT_SHA || e.CF_PAGES_COMMIT_SHA || e.GITHUB_SHA || git('rev-parse', 'HEAD')
  const branch = e.WORKERS_CI_BRANCH || e.CF_PAGES_BRANCH
    || (e.GITHUB_ACTIONS === 'true' ? (e.GITHUB_HEAD_REF || (e.GITHUB_REF_TYPE === 'branch' ? e.GITHUB_REF_NAME : '')) : '')
    || git('rev-parse', '--abbrev-ref', 'HEAD')
  const remote = e.GITHUB_SERVER_URL && e.GITHUB_REPOSITORY
    ? `${e.GITHUB_SERVER_URL}/${e.GITHUB_REPOSITORY}`
    : git('remote', 'get-url', 'origin')
  return {
    repositoryUrl: remote ? cleanRepositoryUrl(remote) : '',
    sha: resolvedSha,
    branch: branch === 'HEAD' ? '' : branch,
    tag: e.GITHUB_REF_TYPE === 'tag' ? e.GITHUB_REF_NAME : undefined,
    authorEmail: git('log', '-1', '--format=%ae', resolvedSha),
    authorName: git('log', '-1', '--format=%an', resolvedSha),
    commitMessage: git('log', '-1', '--format=%s', resolvedSha),
  }
}

// ── Release tags ─────────────────────────────────────────────────────────────
// Cloudflare's clone has no tags, so these ask origin.

export function listReleaseTags(pattern = /^v\d+\.\d+\.\d+$/) {
  const r = spawnSync('git', ['ls-remote', '--tags', 'origin', 'refs/tags/v*'], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ls-remote --tags failed: ${(r.stderr || '').trim()}`)
  const tags = []
  for (const line of r.stdout.split('\n')) {
    const [lineSha, ref] = line.trim().split(/\s+/)
    if (!ref) continue
    // Annotated tags list a peeled ^{} line carrying the commit SHA.
    const tag = ref.replace(/^refs\/tags\//, '').replace(/\^\{\}$/, '')
    if (pattern.test(tag)) tags.push({ tag, sha: lineSha })
  }
  return tags
}

export const releaseTagFor = sha => listReleaseTags().find(t => t.sha === sha)?.tag ?? null

export function latestReleaseTag(tags) {
  const key = t => t.slice(1).split('.').map(Number)
  return [...new Set(tags.map(t => t.tag))]
    .sort((a, b) => { const [x, y] = [key(a), key(b)]; return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] })
    .at(-1) ?? null
}

/**
 * The version a build reports: its release tag, or `<last release>-dev+<sha>`
 * for anything else, or `0.0.0-dev+<sha>` before the first release (or when
 * origin's tags can't be read). SemVer build metadata, so tools sort it.
 */
export function versionFor(sha) {
  const short = (sha ?? '').slice(0, 7)
  try {
    const tags = listReleaseTags()
    const own = tags.find(t => t.sha === sha)?.tag
    if (own) return own
    return `${latestReleaseTag(tags) ?? '0.0.0'}-dev+${short}`
  } catch {
    return `0.0.0-dev+${short}`
  }
}

/**
 * Exits 1 (deploys nothing) unless `sha` carries a vX.Y.Z tag; returns the tag.
 * ALLOW_UNTAGGED_PRODUCTION_DEPLOY=1 (a build variable set for one build, then
 * removed) overrides it for an emergency and returns null.
 */
export function assertReleasedCommit(sha, prefix = '[deploy]') {
  if (process.env.ALLOW_UNTAGGED_PRODUCTION_DEPLOY === '1') {
    console.warn(`${prefix} ALLOW_UNTAGGED_PRODUCTION_DEPLOY=1: deploying ${sha} without a release tag.`)
    return null
  }
  let tag
  try {
    tag = releaseTagFor(sha)
  } catch (err) {
    console.error(`${prefix} Couldn't list release tags (${err.message}). Refusing to deploy production unchecked.`)
    process.exit(1)
  }
  if (!tag) {
    console.error(`${prefix} ${sha} has no vX.Y.Z tag. Production deploys only released commits.`)
    process.exit(1)
  }
  console.log(`${prefix} ${sha} is release ${tag}.`)
  return tag
}

/**
 * Branch → environment name. `map` is { branch: env }; unlisted branches are
 * 'preview', and no branch at all (a local run) is 'development'.
 */
export function resolveDeployEnv(branch, map = { production: 'production', main: 'staging' }) {
  if (!branch) return 'development'
  return map[branch] ?? 'preview'
}

// ── Links and IDs ────────────────────────────────────────────────────────────

/**
 * Best available link for this run: the Actions run, the Pages deployment, the
 * Workers Build page when CLOUDFLARE_ACCOUNT_ID is set as a build variable,
 * else the commit. Workers Builds has no build-URL variable of its own.
 */
export function ciUrl(gitInfo, { worker } = {}) {
  const e = process.env
  if (e.GITHUB_ACTIONS === 'true') return `${e.GITHUB_SERVER_URL}/${e.GITHUB_REPOSITORY}/actions/runs/${e.GITHUB_RUN_ID}`
  if (e.CF_PAGES_URL) return e.CF_PAGES_URL
  if (e.WORKERS_CI_BUILD_UUID && e.CLOUDFLARE_ACCOUNT_ID && worker) {
    return `https://dash.cloudflare.com/${e.CLOUDFLARE_ACCOUNT_ID}/workers/services/view/${worker}/production/builds/${e.WORKERS_CI_BUILD_UUID}`
  }
  return `${gitInfo.repositoryUrl}/commit/${gitInfo.sha}`
}

/**
 * A stable ID for this run. Not the commit SHA: several Workers, and retries,
 * build the same commit.
 */
export function runId(name, gitInfo) {
  const e = process.env
  if (e.WORKERS_CI_BUILD_UUID) return e.WORKERS_CI_BUILD_UUID
  if (e.GITHUB_RUN_ID) return `${e.GITHUB_RUN_ID}-${e.GITHUB_RUN_ATTEMPT ?? 1}-${name}`
  return `${gitInfo.sha}-${name}-${Date.now()}`
}
