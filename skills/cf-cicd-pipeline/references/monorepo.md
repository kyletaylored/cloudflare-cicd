# Repos with several Workers, or Workers and Pages

## Layout

```
repo/
  workers/api/      wrangler.jsonc  (name: shop-api, env.staging → shop-api-staging)
  workers/jobs/     wrangler.jsonc  (name: shop-jobs; queue consumer, crons)
  site/             Pages project or Worker with static assets
  packages/schema/  shared code imported by api and site
  scripts/          cf-builds.mjs, ci-run.mjs, ci-lib.mjs (repo root, zero-dependency; plus any reporter module)
  cloudflare-builds.json
```

For new projects or migrations, load **cloudflare:wrangler** or **cloudflare:cf-cli**. The [Workers monorepo template](https://github.com/jahands/workers-monorepo-template) is a good reference for Turborepo plus pnpm workspaces.

## One Builds entry per Worker

- `rootDirectory` (in both `production` and `previews`): the folder with that Worker's Wrangler config. Commands run there.
- Watch paths: the Worker's folder, **every shared package it imports**, the lockfile, and any root script its deploy runs (`scripts/ci-run.mjs`). Missing a shared package means a change to it never deploys.
- The install runs from `rootDirectory`. In an npm/pnpm workspace that can miss hoisted dependencies. Install from the root in the build command (`cd ../.. && npm ci`), or use the package manager's filter (`pnpm install --frozen-lockfile --filter shop-api...`).
- Turborepo: the deploy command can be `npx turbo run deploy --filter=shop-api`. Turbo's remote cache isn't the Builds cache. Skip it, or configure it with a token as a build secret.

## Ordering and cross-Worker dependencies

Workers Builds builds each Worker independently, in parallel up to the account's concurrency (1 on Free, 6 on Paid), with no ordering. If the deploy order matters:

- **Service bindings.** A Worker can deploy before the Worker it binds to only if that Worker already exists. Wrangler errors otherwise. New Workers need one manual deploy first.
- **Database migrations before code.** Run `wrangler d1 migrations apply --remote` inside the same Worker's deploy step, before `wrangler deploy`. Record a Time Travel bookmark first, so a bad migration can be restored.
- **A strict chain** (API before front end): move those Workers to GitHub Actions with `needs:` (see `release-patterns.md`). Or keep the chain in one Worker's deploy script.

## Previews across several Workers

- Each Worker gets its own Preview for a branch. Previews of different Workers are **not** connected: a service binding from `web`'s Preview calls the deployed Worker it names, never `api`'s Preview.
- Give each Worker that others bind to a deployed `-staging` environment built from `main` (`productionBranch: "main"`, `previews: false` in `cloudflare-builds.json`). Point the callers' `previews.services` at it, so Previews and staging never touch production data.
- A branch that changes both `api` and `web` is checked as: `web`'s Preview against staging `api`, plus `api`'s Preview over HTTP. Full end-to-end testing of both changes happens on staging after merge.

## Pages and Workers together

- Pages projects count builds (500/month on the Free plan). Workers Builds counts minutes. Watch paths and preview branch limits help both.
- A Pages project's preview service bindings (`[env.preview]`) can point at the same `-staging` Worker, so Pages previews get the staging backend.
- Pages is a good fit for mostly static front ends (see SKILL.md, "Pages or Workers static assets"). Choose Workers with static assets when the front end needs Worker Previews with isolated resources or Durable Objects.
- Pages build env exposes `CF_PAGES_BRANCH`, `CF_PAGES_COMMIT_SHA` and `CF_PAGES_URL`. Workers Builds exposes `WORKERS_CI_BRANCH` and `WORKERS_CI_COMMIT_SHA`, and has no URL variable. `ci-lib.mjs` reads both.

## Required checks with many Workers

Each Worker posts its own check run (`Workers Builds: <worker>`). Requiring them all in the ruleset blocks PRs that a Worker's watch paths skip, because a skipped Worker posts no check. Require only a GitHub `ci-ok` aggregator, and let it read the Cloudflare check runs it needs (`gh api repos/{o}/{r}/commits/{sha}/check-runs`) when you want them to gate.
