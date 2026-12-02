#!/usr/bin/env node
// cf-builds: keep Workers Builds (Worker Previews model) and Pages build
// settings in the repo (cloudflare-builds.json), and inspect builds from CI.
//
// Zero dependencies; Node 18+ (global fetch). Copy it into the repo, e.g.
// scripts/cf-builds.mjs, and run it with node.
//
//   node scripts/cf-builds.mjs pull [--worker <name>]... [--pages <project>]...  print current settings as config
//   node scripts/cf-builds.mjs plan [--exit-code]                                diff config against Cloudflare
//   node scripts/cf-builds.mjs apply [--prune] [--rotate-secrets] [--update-existing-previews]
//   node scripts/cf-builds.mjs previews <worker> [--branch <b> --auto-build true|false --auto-delete true|false]
//   node scripts/cf-builds.mjs build <worker> --branch <branch> [--wait]        build that branch's Preview now
//   node scripts/cf-builds.mjs wait <build_uuid> [--timeout <seconds>]
//   node scripts/cf-builds.mjs logs <build_uuid>
//   node scripts/cf-builds.mjs builds <worker> [--limit <n>]                     recent builds
//   node scripts/cf-builds.mjs live <worker>                                     commit(s) serving traffic
//   node scripts/cf-builds.mjs limits                                            build-minute status
//
// Production builds start from pushes to the production branch (moved by
// release.yml once a project releases from tags), not from this script.
//
// Environment:
//   CLOUDFLARE_ACCOUNT_ID  account that owns the Workers (or "accountId" in the config)
//   CLOUDFLARE_API_TOKEN   a USER-owned token: Workers Builds Configuration Edit, Workers
//                          Scripts Read, and Pages Edit if the config has Pages projects.
//                          Account-owned tokens get "Invalid token" from the Builds API.
//   GITHUB_TOKEN/GH_TOKEN  optional; only used to look up repo IDs of a private repo when
//                          a Worker is connected to Builds for the first time
//   <SECRET NAMES>         values for the build secrets the config lists, read at apply time
//
// Option: --config <path> (default ./cloudflare-builds.json).

import { readFileSync, existsSync, appendFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

const API = 'https://api.cloudflare.com/client/v4'

// ── CLI ──────────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2)
const command = argv[0]
const positional = []
const flags = {}
for (let i = 1; i < argv.length; i++) {
  const a = argv[i]
  if (!a.startsWith('--')) { positional.push(a); continue }
  const key = a.slice(2)
  const next = argv[i + 1]
  let value = true
  if (next !== undefined && !next.startsWith('--')) {
    value = next
    i++
  }
  if (flags[key] === undefined) flags[key] = value
  else flags[key] = [].concat(flags[key], value)
}
const list = v => (v === undefined || v === true ? [] : [].concat(v))
const bool = v => (v === undefined ? undefined : v === true || v === 'true')

function die(msg, code = 1) {
  console.error(`cf-builds: ${msg}`)
  process.exit(code)
}

// ── Config ───────────────────────────────────────────────────────────────────

const CONFIG_PATH = flags.config || 'cloudflare-builds.json'
const needsConfig = ['plan', 'apply'].includes(command)
if (needsConfig && !existsSync(CONFIG_PATH)) die(`${CONFIG_PATH} not found. Run \`pull\` to generate one from the current settings.`)
const config = existsSync(CONFIG_PATH) ? JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) : {}

const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID || config.accountId
const TOKEN = process.env.CLOUDFLARE_API_TOKEN

function repository() {
  if (config.repository) return config.repository
  const r = spawnSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' })
  const m = (r.stdout || '').trim().match(/github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/)
  if (!m) die('Set "repository": "<owner>/<repo>" in the config; the git remote is not a GitHub URL.')
  return `${m[1]}/${m[2]}`
}

// ── Cloudflare API ───────────────────────────────────────────────────────────

async function cf(method, path, body, { allow404 = false } = {}) {
  if (!TOKEN) die('CLOUDFLARE_API_TOKEN is not set.')
  if (!ACCOUNT_ID && path.includes('{account}')) die('CLOUDFLARE_ACCOUNT_ID is not set.')
  const url = API + path.replace('{account}', `accounts/${ACCOUNT_ID}`)
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, ...(body && { 'Content-Type': 'application/json' }) },
    ...(body && { body: JSON.stringify(body) }),
  })
  if (allow404 && res.status === 404) return null
  const text = await res.text()
  let json
  try { json = JSON.parse(text) } catch { json = { success: false, errors: [{ message: text.slice(0, 300) }] } }
  if (!res.ok || json.success === false) {
    const errs = (json.errors || []).map(e => `${e.code ?? ''} ${e.message}`.trim()).join('; ')
    const hint = /invalid token/i.test(errs) ? ' (the Builds API needs a user-owned token, not an account-owned one)' : ''
    throw new Error(`${method} ${path} → ${res.status}: ${errs || res.statusText}${hint}`)
  }
  return json
}

let scriptsCache
async function workerTag(name) {
  scriptsCache ??= (await cf('GET', '/{account}/workers/scripts')).result
  const s = scriptsCache.find(x => x.id === name)
  if (!s) die(`Worker "${name}" not found in account ${ACCOUNT_ID}. Deploy it once (wrangler deploy) so it exists before connecting Builds.`)
  return s.tag
}

/** The Worker's build configuration, or null when it isn't connected to Builds. */
async function buildConfig(name) {
  const json = await cf('GET', `/{account}/builds/workers/${await workerTag(name)}`, undefined, { allow404: true })
  return json?.result ?? null
}

// ── Normalization ────────────────────────────────────────────────────────────

const rootDir = d => (d ?? '').replace(/^\/+|\/+$/g, '') || '/'
const sameList = (a, b) => JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...(b ?? [])].sort())
const fmt = v => (v === undefined || v === null ? '(unset)' : JSON.stringify(v))

// Fields shared by production_settings and previews_base_config.
const SETTINGS = {
  rootDirectory: { api: 'root_directory', norm: rootDir },
  buildCommand:  { api: 'build_command', norm: v => v ?? '' },
  deployCommand: { api: 'deploy_command' },
  pathIncludes:  { api: 'path_includes', list: true },
  pathExcludes:  { api: 'path_excludes', list: true },
  buildCaching:  { api: 'build_caching_enabled', norm: v => v !== false },
}
const DEFAULT_DEPLOY = { production: 'npx wrangler deploy', previews: 'npx wrangler preview' }

function fromApiSettings(s = {}) {
  const out = {}
  for (const [k, f] of Object.entries(SETTINGS)) if (s[f.api] !== undefined) out[k] = s[f.api]
  const env = s.environment_variables ?? {}
  const vars = Object.fromEntries(Object.entries(env).filter(([, v]) => v && !v.is_secret).map(([k, v]) => [k, v.value]))
  const secrets = Object.entries(env).filter(([, v]) => v?.is_secret).map(([k]) => k)
  if (Object.keys(vars).length) out.vars = vars
  if (secrets.length) out.secrets = secrets
  return out
}

function diffSettings(current = {}, desired = {}, kind) {
  const changes = []
  const want = { deployCommand: DEFAULT_DEPLOY[kind], ...desired }
  for (const [k, f] of Object.entries(SETTINGS)) {
    if (want[k] === undefined) continue
    const norm = f.norm ?? (x => x)
    const equal = f.list ? sameList(current[k], want[k]) : norm(current[k]) === norm(want[k])
    if (!equal) changes.push({ field: k, from: current[k], to: want[k] })
  }
  return changes
}

function diffVars(remoteEnv = {}, vars = {}, secrets = []) {
  const out = []
  for (const [k, v] of Object.entries(vars)) {
    const r = remoteEnv[k]
    if (!r) out.push({ key: k, action: 'set', value: String(v) })
    else if (r.is_secret || r.value !== String(v)) out.push({ key: k, action: 'set', value: String(v), from: r.is_secret ? '(secret)' : r.value })
  }
  for (const k of secrets) {
    const r = remoteEnv[k]
    if (!r) out.push({ key: k, action: 'secret', reason: 'missing in Cloudflare' })
    else if (!r.is_secret) out.push({ key: k, action: 'secret', reason: 'stored as a plain variable' })
    else if (flags['rotate-secrets']) out.push({ key: k, action: 'secret', reason: 'rotate' })
  }
  for (const k of Object.keys(remoteEnv)) if (!(k in vars) && !secrets.includes(k)) out.push({ key: k, action: 'extra' })
  return out
}

function secretValue(key) {
  const v = process.env[key]
  if (!v) die(`Secret ${key} needs a value: set $${key} in the environment for this run.`)
  return v
}

/** API settings body for one section: only changed fields, plus variable changes. */
function settingsPatch(changes, varChanges, prune) {
  const body = {}
  for (const c of changes) body[SETTINGS[c.field].api] = c.to
  const env = {}
  for (const c of varChanges) {
    if (c.action === 'set') env[c.key] = { value: c.value, is_secret: false }
    if (c.action === 'secret') env[c.key] = { value: secretValue(c.key), is_secret: true }
    if (c.action === 'extra' && prune) env[c.key] = null
  }
  if (Object.keys(env).length) body.environment_variables = env
  return body
}

function fullSettings(desired, kind) {
  const body = {}
  const want = { deployCommand: DEFAULT_DEPLOY[kind], ...desired }
  for (const [k, f] of Object.entries(SETTINGS)) if (want[k] !== undefined) body[f.api] = want[k]
  const env = {}
  for (const [k, v] of Object.entries(desired.vars ?? {})) env[k] = { value: String(v), is_secret: false }
  for (const k of desired.secrets ?? []) env[k] = { value: secretValue(k), is_secret: true }
  if (Object.keys(env).length) body.environment_variables = env
  return body
}

// ── Pages ────────────────────────────────────────────────────────────────────

const PAGES_FIELDS = {
  productionBranch: {},
  previews: {},
  pathIncludes: { list: true },
  pathExcludes: { list: true },
  rootDir: { norm: rootDir },
  buildCommand: {},
  destinationDir: {},
  buildCaching: { norm: Boolean },
}

function fromApiPages(p) {
  const sc = p.source?.config ?? {}
  const setting = sc.preview_deployment_setting
  return {
    productionBranch: sc.production_branch ?? p.production_branch,
    previews: setting === 'custom'
      ? { include: sc.preview_branch_includes ?? [], exclude: sc.preview_branch_excludes ?? [] }
      : (setting ?? 'all'),
    pathIncludes: sc.path_includes ?? ['*'],
    pathExcludes: sc.path_excludes ?? [],
    rootDir: p.build_config?.root_dir ?? '',
    buildCommand: p.build_config?.build_command ?? '',
    destinationDir: p.build_config?.destination_dir ?? '',
    buildCaching: p.build_config?.build_caching ?? false,
  }
}

const normPreviews = v => (typeof v === 'string' ? v : { include: [...(v.include ?? [])].sort(), exclude: [...(v.exclude ?? [])].sort() })

function diffPages(current, desired) {
  const changes = []
  for (const [k, f] of Object.entries(PAGES_FIELDS)) {
    if (desired[k] === undefined) continue
    let equal
    if (k === 'previews') equal = JSON.stringify(normPreviews(current[k])) === JSON.stringify(normPreviews(desired[k]))
    else if (f.list) equal = sameList(current[k], desired[k])
    else equal = (f.norm ?? (x => x))(current[k]) === (f.norm ?? (x => x))(desired[k])
    if (!equal) changes.push({ field: k, from: current[k], to: desired[k] })
  }
  return changes
}

function pagesPatch(project, desired) {
  const sc = { ...(project.source?.config ?? {}) }
  if (desired.productionBranch !== undefined) sc.production_branch = desired.productionBranch
  if (desired.previews !== undefined) {
    if (typeof desired.previews === 'string') {
      sc.preview_deployment_setting = desired.previews
    } else {
      sc.preview_deployment_setting = 'custom'
      sc.preview_branch_includes = desired.previews.include ?? []
      sc.preview_branch_excludes = desired.previews.exclude ?? []
    }
  }
  if (desired.pathIncludes !== undefined) sc.path_includes = desired.pathIncludes
  if (desired.pathExcludes !== undefined) sc.path_excludes = desired.pathExcludes
  const bc = { ...(project.build_config ?? {}) }
  if (desired.rootDir !== undefined) bc.root_dir = desired.rootDir
  if (desired.buildCommand !== undefined) bc.build_command = desired.buildCommand
  if (desired.destinationDir !== undefined) bc.destination_dir = desired.destinationDir
  if (desired.buildCaching !== undefined) bc.build_caching = desired.buildCaching
  return {
    ...(desired.productionBranch !== undefined && { production_branch: desired.productionBranch }),
    build_config: bc,
    ...(project.source && { source: { type: project.source.type, config: sc } }),
  }
}

// ── Plan ─────────────────────────────────────────────────────────────────────

async function buildPlan() {
  const steps = []
  for (const [worker, want] of Object.entries(config.workers ?? {})) {
    const current = await buildConfig(worker)
    const previewsOn = want.previews !== undefined && want.previews !== false
    if (!current) {
      steps.push({ kind: 'connect', worker, want, previewsOn })
      continue
    }
    const changes = []
    const repoBranch = current.git_repository?.branch
    if (want.productionBranch && want.productionBranch !== repoBranch) changes.push({ section: 'productionBranch', from: repoBranch, to: want.productionBranch })
    if (want.previews !== undefined && previewsOn !== !!current.previews_enabled) changes.push({ section: 'previewsEnabled', from: !!current.previews_enabled, to: previewsOn })
    const sections = [['production', 'production_settings', want.production ?? {}]]
    if (previewsOn) sections.push(['previews', 'previews_base_config', want.previews])
    for (const [kind, apiKey, desired] of sections) {
      const remote = current[apiKey] ?? {}
      const fieldChanges = diffSettings(fromApiSettings(remote), desired, kind)
      const varChanges = diffVars(remote.environment_variables, desired.vars, desired.secrets)
      // Turning previews on sends the whole base config, build token included.
      // --update-existing-previews resends it even when unchanged, so existing
      // Previews pick up base-config changes applied earlier without the flag.
      const enabling = kind === 'previews' && !current.previews_enabled
      const full = enabling || (kind === 'previews' && !!flags['update-existing-previews'])
      // Previews being turned on need a build token; reuse the Worker's production one.
      const token = enabling ? current.production_settings?.build_token_uuid : undefined
      if (fieldChanges.length || varChanges.length || full) changes.push({ section: kind, apiKey, fieldChanges, varChanges, full, enabling, token, desired })
    }
    if (changes.length) steps.push({ kind: 'update', worker, changes })
  }
  for (const [project, desired] of Object.entries(config.pages ?? {})) {
    const p = (await cf('GET', `/{account}/pages/projects/${project}`)).result
    const changes = diffPages(fromApiPages(p), desired)
    if (changes.length) steps.push({ kind: 'pages', project, changes, patch: pagesPatch(p, desired) })
  }
  return steps
}

function printPlan(steps) {
  const prune = !!flags.prune
  let count = 0
  for (const s of steps) {
    if (s.kind === 'connect') {
      count++
      console.log(`+ worker ${s.worker}: connect to Builds (${repository()}, production branch ${s.want.productionBranch ?? 'main'}, previews ${s.previewsOn ? 'on' : 'off'})`)
      for (const [kind, desired] of [['production', s.want.production ?? {}], ...(s.previewsOn ? [['previews', s.want.previews]] : [])]) {
        const full = { deployCommand: DEFAULT_DEPLOY[kind], ...desired }
        for (const k of Object.keys(SETTINGS)) if (full[k] !== undefined) console.log(`    ${kind}.${k} = ${fmt(full[k])}`)
        for (const [k, v] of Object.entries(desired.vars ?? {})) console.log(`    ${kind}.var ${k} = ${fmt(String(v))}`)
        for (const k of desired.secrets ?? []) console.log(`    ${kind}.secret ${k} (value from $${k})`)
      }
    } else if (s.kind === 'update') {
      let real = 0
      const lines = []
      for (const c of s.changes) {
        if (c.section === 'productionBranch') { real++; lines.push(`    production branch: ${fmt(c.from)} → ${fmt(c.to)}`) }
        else if (c.section === 'previewsEnabled') { real++; lines.push(`    previews: ${c.from ? 'on' : 'off'} → ${c.to ? 'on' : 'off'}`) }
        else {
          if (c.full && !c.fieldChanges.length && !c.varChanges.length) { real++; lines.push(`    ${c.section}: resend base config to existing Previews`) }
          for (const f of c.fieldChanges) { real++; lines.push(`    ${c.section}.${f.field}: ${fmt(f.from)} → ${fmt(f.to)}`) }
          for (const v of c.varChanges) {
            if (v.action === 'set') { real++; lines.push(`    ${c.section}.var ${v.key}: ${fmt(v.from)} → ${fmt(v.value)}`) }
            if (v.action === 'secret') { real++; lines.push(`    ${c.section}.secret ${v.key}: set from $${v.key} (${v.reason})`) }
            if (v.action === 'extra') { if (prune) real++; lines.push(`    ${c.section}.${prune ? 'delete' : 'keep (not in config; --prune deletes)'} ${v.key}`) }
          }
        }
      }
      console.log(`~ worker ${s.worker}`)
      for (const l of lines) console.log(l)
      count += real
    } else if (s.kind === 'pages') {
      count++
      console.log(`~ pages ${s.project}`)
      for (const c of s.changes) console.log(`    ${c.field}: ${fmt(c.from)} → ${fmt(c.to)}`)
    }
  }
  if (!count) console.log('No changes. Cloudflare matches the config.')
  return count
}

// ── Apply ────────────────────────────────────────────────────────────────────

let buildToken
async function buildTokenUuid() {
  if (buildToken) return buildToken
  const tokens = (await cf('GET', '/{account}/builds/tokens')).result || []
  const want = config.buildToken
  const match = want
    ? tokens.find(t => t.build_token_uuid === want || t.build_token_name === want)
    : tokens.length === 1 ? tokens[0] : null
  if (!match) {
    const names = tokens.map(t => `"${t.build_token_name}"`).join(', ') || 'none'
    die(`Set "buildToken" in the config to one of: ${names}. Create one under a Worker's Settings → Builds → API token if there are none.`)
  }
  buildToken = match.build_token_uuid
  return buildToken
}

let gitRepo
async function gitRepository(branch) {
  if (!gitRepo) {
    const [owner, name] = repository().split('/')
    const gh = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
    const res = await fetch(`https://api.github.com/repos/${owner}/${name}`, { headers: gh ? { Authorization: `Bearer ${gh}` } : {} })
    if (!res.ok) die(`Could not read github.com/${owner}/${name} (${res.status}). For a private repo set GITHUB_TOKEN.`)
    const repo = await res.json()
    gitRepo = {
      provider_type: 'github',
      provider_account_id: String(repo.owner.id),
      provider_account_name: repo.owner.login,
      repo_id: String(repo.id),
      repo_name: repo.name,
    }
  }
  return { ...gitRepo, branch }
}

async function apply(steps) {
  const prune = !!flags.prune
  const qs = flags['update-existing-previews'] ? '?patch_existing_previews=true' : ''
  for (const s of steps) {
    if (s.kind === 'connect') {
      const token = await buildTokenUuid()
      const body = {
        script_tag: await workerTag(s.worker),
        git_repository: await gitRepository(s.want.productionBranch ?? 'main'),
        production_settings: { ...fullSettings(s.want.production ?? {}, 'production'), build_token_uuid: token },
        previews_enabled: s.previewsOn,
        ...(s.previewsOn && { previews_base_config: { ...fullSettings(s.want.previews, 'previews'), build_token_uuid: token } }),
      }
      await cf('POST', '/{account}/builds/workers', body)
      console.log(`connected worker ${s.worker}`)
    } else if (s.kind === 'update') {
      const body = {}
      for (const c of s.changes) {
        if (c.section === 'productionBranch') body.git_repository = { branch: c.to }
        else if (c.section === 'previewsEnabled') body.previews_enabled = c.to
        else if (c.full) {
          body[c.apiKey] = fullSettings(c.desired, c.section)
          if (c.enabling) body[c.apiKey].build_token_uuid = c.token ?? (await buildTokenUuid())
        }
        else {
          const patch = settingsPatch(c.fieldChanges, c.varChanges, prune)
          if (Object.keys(patch).length) body[c.apiKey] = patch
        }
      }
      if (!Object.keys(body).length) continue
      await cf('PATCH', `/{account}/builds/workers/${await workerTag(s.worker)}${qs}`, body)
      console.log(`updated worker ${s.worker}`)
    } else if (s.kind === 'pages') {
      await cf('PATCH', `/{account}/pages/projects/${s.project}`, s.patch)
      console.log(`updated pages ${s.project}`)
    }
  }
}

// ── Pull ─────────────────────────────────────────────────────────────────────

async function pull() {
  let workers = list(flags.worker)
  let pages = list(flags.pages)
  if (!workers.length && !pages.length) {
    workers = Object.keys(config.workers ?? {})
    pages = Object.keys(config.pages ?? {})
  }
  if (!workers.length && !pages.length) die('Name what to pull: --worker <name> (repeatable) and/or --pages <project>.')
  const out = { repository: config.repository ?? repository(), ...(config.buildToken && { buildToken: config.buildToken }), workers: {}, pages: {} }
  for (const w of workers) {
    const c = await buildConfig(w)
    if (!c) { console.error(`cf-builds: ${w} is not connected to Builds; skipped.`); continue }
    out.workers[w] = {
      productionBranch: c.git_repository?.branch,
      production: fromApiSettings(c.production_settings),
      previews: c.previews_enabled ? fromApiSettings(c.previews_base_config) : false,
    }
  }
  for (const p of pages) out.pages[p] = fromApiPages((await cf('GET', `/{account}/pages/projects/${p}`)).result)
  if (!Object.keys(out.pages).length) delete out.pages
  console.log(JSON.stringify(out, null, 2))
}

// ── Previews ─────────────────────────────────────────────────────────────────

async function listPreviews(worker) {
  return (await cf('GET', `/{account}/builds/workers/${await workerTag(worker)}/previews`)).result || []
}

async function previews() {
  const worker = positional[0] || die('Usage: previews <worker> [--branch <b> --auto-build true|false --auto-delete true|false]')
  const all = await listPreviews(worker)
  if (flags.branch) {
    const p = all.find(x => x.branch === flags.branch) || die(`No Preview for branch ${flags.branch} on ${worker}.`)
    const body = {}
    if (bool(flags['auto-build']) !== undefined) body.auto_build = bool(flags['auto-build'])
    if (bool(flags['auto-delete']) !== undefined) body.auto_delete = bool(flags['auto-delete'])
    if (Object.keys(body).length) {
      await cf('PATCH', `/{account}/builds/workers/${await workerTag(worker)}/previews/${p.preview_id}`, body)
      console.log(`updated Preview ${p.branch}: ${JSON.stringify(body)}`)
      return
    }
  }
  for (const p of all) console.log(`${p.branch}  auto_build=${p.auto_build}  auto_delete=${p.auto_delete}  id=${p.preview_id}`)
}

// ── Builds ───────────────────────────────────────────────────────────────────

const TERMINAL = new Set(['success', 'fail', 'failure', 'skipped', 'cancelled', 'canceled', 'terminated'])

function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`)
}

async function startBuild() {
  const worker = positional[0] || die('Usage: build <worker> --branch <branch> [--wait]')
  if (!flags.branch || flags.branch === true) die('Pass --branch <branch>. Production builds start from pushes to the production branch.')
  const p = (await listPreviews(worker)).find(x => x.branch === flags.branch)
  if (!p) die(`No Preview for branch ${flags.branch} on ${worker}. Previews are created by the first push to a branch while previews are on.`)
  const json = await cf('POST', `/{account}/builds/workers/${await workerTag(worker)}/previews/${p.preview_id}/builds`, { branch: flags.branch })
  const uuid = json.result?.build_uuid
  console.log(`Started build ${uuid} for ${worker} Preview ${flags.branch}.`)
  setOutput('build_uuid', uuid)
  if (flags.wait) await waitFor(uuid)
}

async function waitFor(uuid) {
  const timeout = Number(flags.timeout || 1500) * 1000
  const started = Date.now()
  let last = ''
  while (true) {
    const b = (await cf('GET', `/{account}/builds/builds/${uuid}`)).result
    const state = `${b.status}${b.build_outcome ? `/${b.build_outcome}` : ''}`
    if (state !== last) { console.log(`[${new Date().toISOString()}] ${uuid}: ${state}`); last = state }
    if (b.build_outcome && TERMINAL.has(b.build_outcome)) {
      setOutput('build_outcome', b.build_outcome)
      if (b.preview_url) { console.log(`Preview URL: ${b.preview_url}`); setOutput('preview_url', b.preview_url) }
      if (b.build_outcome === 'success' || b.build_outcome === 'skipped') return
      await printLogs(uuid)
      die(`build ${uuid} ended with ${b.build_outcome}`)
    }
    if (Date.now() - started > timeout) die(`timed out waiting for ${uuid} (last state ${state})`)
    await new Promise(r => setTimeout(r, 10_000))
  }
}

async function printLogs(uuid) {
  let cursor
  for (let i = 0; i < 50; i++) {
    const json = await cf('GET', `/{account}/builds/builds/${uuid}/logs${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`)
    const r = json.result ?? {}
    const lines = r.lines ?? (Array.isArray(r) ? r : null)
    if (!lines) { console.log(JSON.stringify(r, null, 2)); return }
    for (const l of lines) console.log(Array.isArray(l) ? l.at(-1) : typeof l === 'string' ? l : (l.message ?? JSON.stringify(l)))
    if (!r.truncated || !r.cursor) return
    cursor = r.cursor
  }
}

async function recentBuilds() {
  const worker = positional[0] || die('Usage: builds <worker> [--limit <n>]')
  const n = Number(flags.limit || 10)
  const json = await cf('GET', `/{account}/builds/workers/${await workerTag(worker)}/builds?per_page=${n}`)
  for (const b of json.result || []) {
    const m = b.build_trigger_metadata ?? {}
    console.log([b.created_on, b.build_uuid, `${b.status}/${b.build_outcome ?? '-'}`, m.build_trigger_source, m.branch, (m.commit_hash ?? '').slice(0, 7), m.commit_message?.split('\n')[0] ?? ''].join('  '))
  }
}

async function live() {
  const worker = positional[0] || die('Usage: live <worker>')
  const dep = (await cf('GET', `/{account}/workers/scripts/${worker}/deployments`)).result?.deployments?.[0]
  if (!dep) die(`${worker} has no deployments.`)
  const ids = dep.versions.map(v => v.version_id)
  const builds = (await cf('GET', `/{account}/builds/builds?version_ids=${ids.join(',')}`)).result?.builds ?? {}
  for (const v of dep.versions) {
    const b = builds[v.version_id]
    console.log(`${v.percentage}%  version ${v.version_id}  ${b ? `build ${b.build_uuid}  commit ${b.build_trigger_metadata?.commit_hash}  branch ${b.build_trigger_metadata?.branch}` : 'no build record (uploaded outside Builds, or older than 90 days)'}`)
  }
}

async function limits() {
  const r = (await cf('GET', '/{account}/builds/account/limits')).result
  console.log(r.has_reached_build_minutes_limit
    ? `Build-minute limit REACHED. Builds resume ${r.build_minutes_refresh_on}.`
    : `Within the build-minute limit. Minutes refresh ${r.build_minutes_refresh_on}.`)
  setOutput('limit_reached', String(!!r.has_reached_build_minutes_limit))
}

// ── Main ─────────────────────────────────────────────────────────────────────

try {
  switch (command) {
    case 'pull': await pull(); break
    case 'plan': {
      const changes = printPlan(await buildPlan())
      if (flags['exit-code'] && changes) process.exit(2)
      break
    }
    case 'apply': {
      const steps = await buildPlan()
      if (!printPlan(steps)) break
      console.log('')
      await apply(steps)
      break
    }
    case 'previews': await previews(); break
    case 'build': await startBuild(); break
    case 'wait': await waitFor(positional[0] || die('Usage: wait <build_uuid>')); break
    case 'logs': await printLogs(positional[0] || die('Usage: logs <build_uuid>')); break
    case 'builds': await recentBuilds(); break
    case 'live': await live(); break
    case 'limits': await limits(); break
    default:
      console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 32).map(l => l.replace(/^\/\/ ?/, '')).join('\n'))
      process.exit(command ? 1 : 0)
  }
} catch (err) {
  die(err.message)
}
