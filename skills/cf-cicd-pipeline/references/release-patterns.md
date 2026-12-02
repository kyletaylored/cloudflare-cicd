# Production releases

Workers Builds deploys production from pushes to one branch; it can't trigger on tags. A project goes through two phases.

## Phase 1: early development (no releases yet)

```
feature branch ──PR (squash)──▶ main ══ production (Workers Builds production branch: main)
feature branch pushes ══ Worker Previews (PR comment with the URL)
```

- `productionBranch: "main"` for each Worker, and Pages `productionBranch: "main"`.
- Deploy command: `ci-run.mjs --only-branch main …`, with no `--require-release-tag`.
- `RELEASE_VERSION` is `0.0.0-dev+<sha>`.
- There's no staging: Previews are where changes are checked before merge.
- **cf-cicd-github:** `ci.yml`, `pr-title.yml`, `.github/release.yml` and the rulesets, but not `release.yml`.

## Phase 2: tag releases (default from the first `v0.1.0` or `v1.0.0`)

```
feature branch ──PR (squash)──▶ main ══ staging (the main Preview)
git push tag vX.Y.Z ──▶ release.yml: admin check → tag on main/hotfix? → optional staging gate
                         → GitHub Release (generated notes) → fast-forward `production` to the tag
production ══ Workers Builds production branch → ci-run --only-branch production --require-release-tag
```

- `productionBranch: "production"` for each Worker. Pages: `productionBranch: "production"`, with `main` among the preview branches.
- Deploy command: `ci-run.mjs --only-branch production --require-release-tag …`. A stray push to `production` builds and deploys nothing. The emergency override is `ALLOW_UNTAGGED_PRODUCTION_DEPLOY=1` as a build variable for one build.
- Staging is each Worker's `main` Preview, plus deployed `-staging` environments for Workers reached through service bindings (see `previews.md`).
- `production` has no ruleset on personal repos: rollback is a force push, and Actions can't be exempted. In orgs, **cf-cicd-github** can protect it with an Actions-only bypass.
- **Switching from phase 1:** follow **cf-cicd-github**'s checklist. In short:
  1. Change the config.
  2. Add `release.yml`.
  3. `cf-builds.mjs apply`.
  4. Push the first tag. `release.yml` creates `production`, and that push starts the first production build.

  Don't create `production` by hand first, or the release has nothing to push.
- **Rollback:** run Release manually with an older tag and `allow_rollback`. It force-moves `production`, and Cloudflare rebuilds that commit. For a faster fix to a bad deploy, use `wrangler rollback` (or the dashboard) to the previous version, then run the workflow so Git matches. Neither rolls back D1 migrations or other data.
- **Hotfix:** branch `hotfix/X.Y.Z` from the production tag, PR fixes into it, tag on it, then PR it back into `main`. The staging gate is skipped because staging runs `main`.
- **Cost:** release.yml is three short `ubuntu-slim` jobs (plus the staging wait, if on). Builds use Cloudflare minutes, and only Workers whose watch paths changed between the old and new `production` rebuild. A release that moves `production` across 20+ commits builds every Worker regardless.

## Alternative: GitHub Actions deploys production

The tag workflow runs `wrangler deploy` itself ([../templates/workflows/deploy-actions.yml](../templates/workflows/deploy-actions.yml)):

- `environment: production` gives you approvals, wait timers and deployment history in GitHub. Environment protection rules on private repos depend on the GitHub plan.
- Use a matrix over Workers, with `needs:` for ordering (migrations → API → front end).
- Turn off Workers Builds for those Workers so the two don't both deploy.
- It costs Actions minutes (free on public repos).

## Choosing

| Want | Use |
|---|---|
| No releases yet; ship on merge | Phase 1 |
| Releases, cheapest for private repos, watch paths keep working | Phase 2 |
| Approvals, strict ordering, public repo | GitHub Actions deploys |
| Mixed: most Workers via Builds, one with migrations needing ordering via Actions | Phase 2 for Builds-managed Workers + Actions for the one |
