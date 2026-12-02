# Worker Previews and staging

Docs: [Previews](https://developers.cloudflare.com/workers/previews/), [Configuration](https://developers.cloudflare.com/workers/previews/configuration/), [Resources and isolation](https://developers.cloudflare.com/workers/previews/resources/), [Custom domains](https://developers.cloudflare.com/workers/previews/custom-domains/). Previews need project-local Wrangler 4.135.0 or later. For the `previews` block itself, load **cloudflare:wrangler**.

## What a Preview is

`npx wrangler preview` creates or updates a Preview for the current branch, under the same Worker:

- its own settings, from the Wrangler `previews` block;
- its own URL: a Preview URL, plus a fixed URL per deployment;
- its own observability;
- a new Durable Object namespace and container instances.

KV, D1, R2 and the rest are isolated only if the `previews` block binds a separate resource. With Workers Builds and Previews on, every push to a non-production branch builds that branch's Preview and comments the URL on the PR.

Previews are the recommended way to test branches. Version URLs use production resources, so don't use them for branch testing. Wrangler environments are separate Workers; use them only for persistent ones, such as staging backends.

## Settings: three places

| Setting | Where |
|---|---|
| Build side: whether Previews are on, the Preview command, root directory, watch paths, build variables | `cloudflare-builds.json` → `previews`, applied with `cf-builds.mjs` |
| Runtime vars and bindings | The Worker's Wrangler `previews` block, committed on `main`. Branches inherit it through Git, and a branch can change its own |
| Runtime secrets | `npx wrangler preview base-config secret put NAME` (applies to new Previews), or `npx wrangler preview secret put NAME --name <preview>` |

Preview settings don't inherit production's. `compatibility_date`, `compatibility_flags` and `assets` stay top-level. Routes, Cron Triggers and Queue consumers target production only, and Workflows bindings use existing Workflows.

## Staging

In phase 2 (tag releases), the production branch is `production`, so `main` is just another branch, and its Preview is staging:

- Bind the `previews` block to **staging** resources (a staging D1, KV namespace, R2 bucket), shared by all Previews unless a branch overrides them.
- Apply D1 migrations to the database the branch's Preview binds before deploying it, in the Preview command (`ci-run.mjs … --step 'migrate=…'`).
- **Service bindings** from a Preview always call a *deployed* Worker, never another Worker's Preview. For each Worker that others call through a service binding, deploy a `-staging` Wrangler environment from `main`. It gets its own entry in `cloudflare-builds.json` with `productionBranch: "main"` and `previews: false`. Point the callers' `previews.services` at it. Alternatively, call that Worker's Preview URL over HTTP instead of a service binding.
- Seed staging data with an idempotent script (`INSERT OR IGNORE` on fixed IDs).

In phase 1 (no releases), `main` is production, and Previews are the only pre-merge environment.

## Controlling when Previews build

Previews are on or off per Worker; there are no branch patterns. Within that:

- **Off for a Worker** (`"previews": false`): that Worker's branch pushes build nothing.
- **One Preview stops rebuilding on pushes:** `cf-builds.mjs previews <worker> --branch <b> --auto-build false`. Build it on demand with `cf-builds.mjs build <worker> --branch <b>`.
- **Watch paths** in `previews.pathIncludes` skip Preview builds for pushes that don't touch the Worker.
- **Cleanup:** with `auto_delete` on, deleting a branch deletes its Preview. Turn on "Automatically delete head branches" (cf-cicd-github does) so merged PRs clean up. Old Previews also age out at the per-Worker limit (100 Free, 500 Paid).
- **Everything in GitHub instead:** with Builds off, a workflow runs `npx wrangler preview --name pr-<number> --json` on PR pushes, and `npx wrangler preview delete --name pr-<number> --skip-confirmation` on close ([examples](https://developers.cloudflare.com/workers/previews/examples/)). It costs Actions minutes, and forked PRs have no access to secrets.

## Access

Preview URLs are **public** by default. `workers.dev` Preview URLs send `X-Robots-Tag: noindex`, but anyone with the link can open them. Options:

- Cloudflare Access on all Previews for the account, on one Worker's Previews, or on specific custom-domain hostnames. Use service tokens for CI smoke tests.
- Serve Previews only on a custom domain behind Access.

Access answers CORS preflights (`OPTIONS`) with 403 even when a service token is present. Point CI smoke tests at a URL that doesn't need a preflight.

Tell the user the URLs are public and let them choose. Don't silently add or skip Access.
