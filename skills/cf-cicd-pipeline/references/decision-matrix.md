# Workers Builds vs GitHub Actions: cost and control

Verify the numbers against current pricing before quoting them to a user: [Workers Builds limits](https://developers.cloudflare.com/workers/ci-cd/builds/limits-and-pricing/), [GitHub Actions billing](https://docs.github.com/en/billing/managing-billing-for-your-products/managing-billing-for-github-actions/about-billing-for-github-actions).

## The two budgets

| | Workers Builds | GitHub Actions (GitHub-hosted) |
|---|---|---|
| Included minutes | 3,000/month (Workers Free), 6,000/month (Workers Paid) | Public repos: free on standard runners. Private: 2,000/month (Free), 3,000 (Pro, Team), 50,000 (Enterprise Cloud) |
| Overage | $0.005/min (Paid plan) | Per-minute by runner size; Linux is the cheapest; each job rounds **up** to a whole minute |
| Concurrency | 1 build per account (Free), 6 (Paid) | 20 concurrent jobs (Free), more on paid plans |
| Timeout | 20 min per build | 6 h per job |
| Machine | 2 vCPU (Free) / 4 vCPU (Paid), 8 GB RAM, 20 GB disk | 2 to 4 vCPU standard; `ubuntu-slim` is a 1-vCPU container at a fraction of the price, good for glue jobs |
| Triggers | Push to a branch (include/exclude patterns), watch paths, Deploy Hooks, API (`branch` or `commit_hash`) | Anything: tags, labels, schedules, `workflow_dispatch`, `workflow_run`, path filters |
| Steps | One build command + one deploy (or Preview) command | Arbitrary jobs, matrices, needs-graphs, environments with approvals |
| Secrets | Build variables/secrets per trigger (64 vars, 5 KB each) | Repo/environment/org secrets, OIDC |
| GitHub feedback | Check run per Worker on the commit; PR comment with the Preview URL | Whatever you post |

Self-hosted runners use no GitHub minutes, in public or private repos. Never attach one to a public repo that accepts fork PRs: a fork's workflow runs on your machine. GitHub has announced and adjusted self-hosted runner charges before, so check the current billing page.

## Presenting the choice

Where the work runs is the user's decision. Present the three options with this repo's numbers (use the estimate below) and a recommendation, then set up what they pick.

1. **Checks in GitHub, deploys in Cloudflare.** Cloudflare builds Previews and production; Actions runs path-filtered tests on each PR. Every PR push spends both budgets: a Preview build and a test run. Recommend it when tests are long or flaky, when the team wants test results in GitHub, or when the Cloudflare Free plan's single concurrent build would queue PRs.
2. **Everything in Cloudflare.** The Preview command runs the tests first (`npm test && npx wrangler preview`), so a failing test means no Preview. Actions only runs the `ci-ok` and `pr-title` gates on `ubuntu-slim`, which take seconds. The `main` ruleset requires the Worker's Cloudflare check run, gated through `ci-ok` when watch paths can skip a Worker (see `monorepo.md`). Recommend it for private repos short on Actions minutes, with short test suites. The costs: Free-plan concurrency of 1 serializes builds, logs live in the Cloudflare dashboard, and each build is capped at 20 minutes.
3. **Everything in GitHub.** Disconnect Workers Builds. Actions runs the tests, `wrangler preview --name <branch>` for Previews, staging from `main`, and production from tags ([../templates/workflows/deploy-actions.yml](../templates/workflows/deploy-actions.yml)). Recommend it for public repos, where minutes are free, and wherever deploys need approvals, strict ordering across Workers and databases, or several Workers deployed from one job.

In every option:

- **Don't pay twice for one commit.** If Actions tests every PR push and Cloudflare also builds Previews, keep the Preview build to building and publishing only, without re-running the tests.
- **Don't make Actions wait on Cloudflare.** A job that polls a Cloudflare build (`cf-builds.mjs build --wait`) bills Actions minutes the whole time. Cloudflare's check run reports on the commit. Wait only when a later job truly depends on the deploy, such as the release workflow's optional staging gate, and then poll from `ubuntu-slim`.

## Estimating a month

Ask the user for: PRs per month, pushes per PR, releases per month, number of Workers/Pages projects, typical build time per Worker, and how many Workers a typical push touches.

```
Actions (PR checks)  = PRs × pushes/PR × Σ(rounded-up minutes of each job that runs)
Cloudflare previews  = PRs × pushes/PR × Workers touched per push × build minutes   (if preview builds are on)
Cloudflare staging   = merges to main × Workers touched × build minutes
Cloudflare prod      = releases × Workers changed since last release × build minutes
Actions (glue)       = releases × ~1 min  +  config-sync runs × ~1 min
```

Worked example: a private repo with 3 Workers + 1 Pages site, 60 PRs/month × 4 pushes, 2-minute builds, 1.5 Workers touched per push, 8 releases.

| Option | Actions min | Cloudflare min |
|---|---|---|
| 1. Checks in GitHub (one combined job, ~3 min), deploys in Cloudflare | 60×4×3 = 720 | Previews 60×4×1.5×2 = 720, staging ~180, prod ~50 |
| 1, with CI split into 3 small jobs (~2 min each) | 60×4×6 = 1,440 | same |
| 2. Everything in Cloudflare (tests add ~1 min per Preview build) | gates only, 60×4×2×1 = 480 on `ubuntu-slim` | Previews 60×4×1.5×3 = 1,080, staging ~180, prod ~50 |
| 3. Everything in GitHub | ~1,700 (tests + Previews + deploys) | 0 |

With a single Cloudflare Free plan build at a time, option 2 also means PRs wait on each other.

Pages counts **builds**, not minutes: 500 builds/month on the Free plan, 5,000 on Pro. Watch paths and preview branch limits save build count there. Pages and a Worker with static assets both serve static requests free, so the choice between them is about features and build accounting, not request cost (see SKILL.md, "Pages or Workers static assets").

## Saving minutes on both sides

- Path filters on both sides: watch paths per trigger, and `dorny/paths-filter` (or `on.pull_request.paths`) in Actions. If a required check is path-filtered, gate the PR on an always-running `ci-ok` aggregator. A path-filtered required check that's skipped stays pending forever.
- Combine small jobs: each GitHub job rounds up to a minute, so 3 jobs of 20 s cost 3 minutes and 1 job of 60 s costs 1.
- Cache `node_modules` in Actions (`actions/cache` keyed on the lockfile hash) and skip `npm ci` on a hit. Keep Cloudflare build caching on (it caches the package manager's global store and framework caches).
- Don't run coverage, E2E or browser tests on every push. Run them weekly, on release, or on demand.
- Concurrency groups (`concurrency: { group: ${{ github.workflow }}-${{ github.ref }}, cancel-in-progress: true }`) cancel superseded PR runs.
- Pin `npx` tools (`npx some-cli@x.y.z`) so they hit the cache and don't change under you.
