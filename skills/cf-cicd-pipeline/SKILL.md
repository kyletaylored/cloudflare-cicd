---
name: cf-cicd-pipeline
description: Plan, set up, or fix CI/CD for Cloudflare Workers and Pages deployed from GitHub. Use when deciding what runs on Workers Builds vs GitHub Actions, budgeting build minutes (especially for private repos), keeping Workers Builds and Pages build settings in the repo through the Builds API, setting up Worker Previews and a staging environment, releasing production from tags (or from main during early development), guarding production deploys, choosing between Pages and Workers static assets, or inspecting Cloudflare builds from scripts or CI. Covers repos with several Workers, or a mix of Workers and Pages.
---

# Cloudflare Workers CI/CD from GitHub

Set up where builds run, keep Cloudflare's build settings in the repo, give every branch a Preview and `main` a staging Preview, and, once the project releases, deploy production only from release tags.

Related skills. Load them rather than repeating them here:

- **cf-cicd-github** (this plugin): rulesets, PR title check, generated release notes, the tag-driven release workflow, and the AGENTS.md conventions. Run it alongside this skill for a new repo.
- **cf-cicd-datadog** (this plugin): optional. Load it only if the project uses Datadog, or the user asks for Datadog CI Visibility or DORA. Don't add observability tooling the user hasn't chosen.
- **cloudflare:wrangler**, **cloudflare:cf-cli**, **cloudflare:workers-best-practices** (Cloudflare's own plugin, `/plugin marketplace add cloudflare/skills`): Wrangler config including the `previews` block, environments, bindings, the `cf` CLI. If that plugin isn't installed, fetch the current docs (`https://developers.cloudflare.com/workers/previews/`, `https://developers.cloudflare.com/workers/ci-cd/builds/`). These products change monthly.

## 1. Inventory the repo

Read before recommending anything:

- Every `wrangler.jsonc|json|toml` and `cloudflare.config.ts` (each is a Worker; `env.*` blocks are separate Workers named `<name>-<env>`), whether each has a `previews` block, and its Wrangler version. Worker Previews need project-local Wrangler 4.135.0+.
- Pages projects: a `pages_build_output_dir` in Wrangler config, or a Pages project in the dashboard.
- Service bindings between Workers. These decide whether staging needs deployed backends (step 4).
- Monorepo tooling (npm/pnpm workspaces, Turborepo) and which shared packages each Worker imports. Those belong in its watch paths.
- Repo visibility and plan: `gh repo view --json visibility,isPrivate,owner`, and the Cloudflare plan (Free or Paid).
- Existing `.github/workflows/*`, and the current Builds settings: `node scripts/cf-builds.mjs pull --worker <name>` (step 3). The dashboard is often configured with no record in the repo, or the repo documents settings (a table in CLAUDE.md or a README) that have drifted from what's live. Compare the two and ask the user which is intended before changing either.
- Build wrapper scripts the project already has (a `scripts/*-ci.mjs` that reports builds, runs migrations, or gates production). Keep them; `ci-run.mjs` is for projects without one. Point the config's commands at the project's own `package.json` scripts.
- The formatter and linter (`biome.json`, `.prettierrc`, `eslint.config.*`) and what CI runs.
- **Phase:** are there release tags yet (`git ls-remote --tags origin 'v*'`)? What's production's branch today?

## 2. Ask where the work runs

This is the user's call. Lay out the three options with what they cost for this repo, say which fits based on what you found, and set up the one they pick. The cost model and a worked example are in [references/decision-matrix.md](references/decision-matrix.md).

| Option | Cloudflare does | GitHub Actions does | Fits |
|---|---|---|---|
| **Checks in GitHub, deploys in Cloudflare** | Previews and production builds | Path-filtered tests on each PR, plus the `ci-ok` and `pr-title` gates | Long or flaky tests; teams who want results in GitHub |
| **Everything in Cloudflare** | Preview builds run the tests, then publish the Preview; production builds | Only the `ci-ok` and `pr-title` gates (seconds) | Private repos short on Actions minutes. Limits: Free plan runs 1 build at a time, logs live in Cloudflare, 20-minute build limit |
| **Everything in GitHub** | Nothing (Builds disconnected) | Tests, Previews (`wrangler preview`), staging and production deploys ([templates/workflows/deploy-actions.yml](templates/workflows/deploy-actions.yml)) | Public repos (Actions minutes are free), deploy approvals, strict cross-Worker ordering |

Whatever they pick, never build the same commit in both systems for the same purpose.

## 3. Keep Builds settings in the repo

Workers Builds settings aren't read from Wrangler config:

- the production branch;
- whether Previews are on;
- the build, deploy and Preview commands;
- the root directory, watch paths and build caching;
- build variables.

They live in Cloudflare, but the Builds API sets all of them. [scripts/cf-builds.mjs](scripts/cf-builds.mjs) syncs them from a `cloudflare-builds.json` in the repo:

1. Copy `scripts/cf-builds.mjs` (plus `ci-run.mjs` and `ci-lib.mjs` if the project has no build wrapper of its own, step 5) to the repo's root `scripts/`. Then run the project's formatter and linter on them (for example `npx @biomejs/biome@<project version> check --write scripts/cf-builds.mjs cloudflare-builds.json`), so CI's lint passes and the files match the project's style.
2. Generate the config from what's live: `node scripts/cf-builds.mjs pull --worker api --worker web --pages docs > cloudflare-builds.json`. Start from [templates/cloudflare-builds.json](templates/cloudflare-builds.json) for a repo with no Builds yet.
3. Edit, then `plan` (shows the diff) and `apply`.
   - `--prune` deletes build variables not in the file; without it they're only reported.
   - `--update-existing-previews` applies Previews base-config changes to existing Previews too, not just new ones.
4. Optionally add [templates/workflows/cloudflare-builds-sync.yml](templates/workflows/cloudflare-builds-sync.yml): `plan` on PRs that touch the file, `apply` on merge to `main`.

Per Worker, the file holds:

- `productionBranch`;
- `production`: root directory, commands, watch paths, caching, vars, secrets;
- `previews`: the same fields, with the Preview command defaulting to `npx wrangler preview`, or `false` to turn Previews off.

Pages projects get their own `pages` section. `previews` here is only the *build* side. Preview runtime settings (vars, bindings) go in each Worker's Wrangler `previews` block, and Preview secrets go in with `npx wrangler preview base-config secret put NAME`.

Auth: `CLOUDFLARE_ACCOUNT_ID` and a **user-owned** API token (My Profile → API Tokens) with Workers Builds Configuration: Edit, Workers Scripts: Read, and Pages: Edit if there are Pages projects. `pull` and `plan` work with Read permissions, so a read-only token is enough to check drift. Account-owned tokens get `Invalid token` from the Builds API. The script reads credentials only from the environment; when the user keeps them in a file, load it without echoing values (`set -a && source <file> && set +a`), and never read or print the token yourself. This is a different token from the *build token* the builds themselves deploy with (`buildToken` in the config).

Show the user the `plan` output and get a yes before `apply`: it changes what deploys. API details are in [references/builds-api.md](references/builds-api.md).

## 4. Previews and staging

- **Every non-production branch gets a Worker Preview** when `previews` is on: an isolated copy of the Worker with its own URL, settings and Durable Object storage. Cloudflare posts the Preview URL on the PR. Turn Previews off per Worker (`"previews": false`), or stop one branch's Preview from rebuilding with `cf-builds.mjs previews <worker> --branch <b> --auto-build false`. Details and access control are in [references/previews.md](references/previews.md).
- **Staging is the `main` Preview**, once production deploys from `production` (step 6). Point the `previews` block's bindings at staging resources (a staging D1, KV, R2), never production ones.
- **Staging backends:** a Preview's service bindings always call a *deployed* Worker, never another Worker's Preview. So each Worker that others reach through a service binding gets a deployed `-staging` Wrangler environment. Its own Builds entry deploys it from `main` (see `shop-api-staging` in the template). The other Workers' `previews.services` point at it. Workers that talk over HTTP don't need one.
- Preview URLs are **public** unless Cloudflare Access protects them. Tell the user, and let them decide.

## 5. Guard production deploys

Use [scripts/ci-run.mjs](scripts/ci-run.mjs) (helpers in [scripts/ci-lib.mjs](scripts/ci-lib.mjs)) as the production deploy command, usually through a package script:

```json
"deploy:cf": "node ../../scripts/ci-run.mjs --name shop-api --only-branch production --require-release-tag --step 'install=npm ci' --step 'migrate=npx wrangler d1 migrations apply DB --remote' --step 'deploy=npx wrangler deploy --var WORKER_VERSION:$RELEASE_VERSION'",
"preview:cf": "node ../../scripts/ci-run.mjs --name shop-api --step 'install=npm ci' --step 'migrate=npx wrangler d1 migrations apply DB --remote --preview' --step 'preview=npx wrangler preview'"
```

`ci-run.mjs`:

- runs the named steps in order and stops at the first failure;
- refuses to run on other branches (`--only-branch`);
- with `--require-release-tag`, refuses commits without a `vX.Y.Z` tag. It checks `git ls-remote` because Cloudflare's clone has no tags. The emergency override is `ALLOW_UNTAGGED_PRODUCTION_DEPLOY=1` as a build variable for one build;
- gives steps `DEPLOY_ENV` (`production`, `staging` for `main`, `preview` otherwise), `RELEASE_VERSION` (the tag, else `v1.4.0-dev+abc1234`, or `0.0.0-dev+abc1234` before any release) and the git variables with the clone token stripped.

Reporting is opt-in with `--reporter <module>`, for example `./dd-ci.mjs` from **cf-cicd-datadog**. With no reporter, nothing is sent anywhere.

Check the migration flags against the project's Wrangler version (**cloudflare:wrangler**). Preview D1 migrations target the database the `previews` block binds.

## 6. Production: early development, then tag releases

See [references/release-patterns.md](references/release-patterns.md).

- **Early development (no release tags yet):** `productionBranch: "main"`, and every merge deploys production. Use `--only-branch main` and no `--require-release-tag`. PR branches still get Previews; there's no separate staging yet.
- **Tag releases (from the first `v0.1.0` or `v1.0.0`):** `productionBranch: "production"`, and the deploy command adds `--only-branch production --require-release-tag`. Pushing a `vX.Y.Z` tag runs **cf-cicd-github**'s `release.yml`, which moves `production` to the tag, and Cloudflare deploys it. `main` becomes the staging Preview. **cf-cicd-github** has the switch-over checklist. Its order matters: don't create `production` by hand.
- **Alternative:** GitHub Actions deploys production on the tag (`deploy-actions.yml`), for approvals or strict ordering.

## 7. Pages or Workers static assets

Treat Pages as a first-class option, not legacy, and give the user the cost picture rather than defaulting to Workers. Check current pricing first: [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/), [Pages limits](https://developers.cloudflare.com/pages/platform/limits/).

- **Static requests are free and unlimited on both.** Code that runs per request (Pages Functions, or a Worker's script) counts against the same Workers request quota: 100,000 a day on Free, 10 million a month included on Paid.
- **Where Workers can cost more:**
  - turning on Workers Caching bills cached asset requests;
  - `run_worker_first` sends matching requests through the Worker, and on the Free plan they return 429s once the daily quota runs out;
  - builds use Workers Builds minutes.
- **Pages builds are counted per build**: 500 a month on Free, 5,000 on Pro.
- **Rule of thumb:** a mostly static site goes on Pages. A site that needs Worker features (Durable Objects, Worker Previews with isolated resources, one build system with its API) goes on Workers.

## 8. Monorepos

See [references/monorepo.md](references/monorepo.md). Each Worker gets its own entry, with `rootDirectory` and watch paths that include the shared packages and the lockfile. Remember the account-wide build concurrency (1 on Free, 6 on Paid): one push that touches four Workers queues four builds.

## Gotchas worth checking every time

- **Double deploy.** Workers Builds runs the build command, then the deploy command. If the build script already deploys, make the deploy command a no-op (`true`). A second `wrangler deploy` replaces the first and drops any `--var` it set.
- **Double build.** `wrangler deploy` runs Wrangler's `build.command`, and Builds ignores that setting for its own build step. Configuring both builds twice.
- **Leaked token.** The clone's `origin` URL contains a GitHub App installation token (`https://x:ghs_…@github.com/…`). Strip the credentials (ci-lib's `cleanRepositoryUrl`) before writing the URL to vars, logs or telemetry.
- **Watch paths.** They're skipped (the build always runs) when a push has 0 changed files, 3,000+ files, or 20+ commits. Confirm with a test push whether they're matched from the repo root or from `rootDirectory`.
- **Missing env vars.** Build variables are build-time only (`process.env`). The Worker reads runtime values from Wrangler `vars`/`previews.vars` and secrets. Set a value in both places if both need it.
- **No build URL.** Builds has no build-URL env var. Use the commit URL, or build the dashboard URL from the account ID, Worker name and `WORKERS_CI_BUILD_UUID`.
- **What Previews don't cover.** Routes, Cron Triggers and Queue consumers target production only, and Workflows bindings use existing Workflows.
- **Retention.** Builds and logs are kept 90 days. The build cache is purged after 7 days unread, 10 GB per project, and caches package-manager stores and known framework dirs, not `node_modules`.
- **Deploy Hooks.** They're unauthenticated URLs (treat as secrets), rate-limited to 10/min per Worker.
- **Over the limit.** `GET /builds/account/limits` returns only whether the account is over its build minutes, not how many remain (`cf-builds.mjs limits`).
- **ANSI codes.** The Builds log viewer shows raw escape codes. `ci-run.mjs` sets `NO_COLOR=1` / `FORCE_COLOR=0` for its steps.
- **Build notifications.** Workers Builds publishes build events to a Queue ([event subscriptions](https://developers.cloudflare.com/workers/ci-cd/builds/event-subscriptions/)). Cloudflare's [notifications template](https://github.com/cloudflare/templates/tree/main/workers-builds-notifications-template) sends them to Slack, Discord or a webhook.
