---
name: cf-cicd-github
description: Set up or audit a GitHub repository's branch model, PR rules and tag-based releases for a project that deploys from Git (built for Cloudflare Workers/Pages, works for any). Use when creating a repo, protecting main with rulesets, protecting release tags, setting merge rules, writing the CI gate, PR title check, release and hotfix workflows, setting up generated release notes, switching a project from deploy-on-merge to tag releases, or adding the branch and PR conventions to AGENTS.md.
---

# GitHub repo setup for tag-released projects

The model is trunk-based. Short-lived branches merge into `main` by squash. Once the project releases, pushing a `vX.Y.Z` tag ships production, with no release button or manual workflow. Release notes are generated from PR titles. Gitflow is documented as an alternative in [references/branching-model.md](references/branching-model.md); set it up only if the user asks.

Pair this with **cf-cicd-pipeline**, which configures the matching Cloudflare side (production branch, Previews, the deploy guard).

## 0. Read the repo first

- `gh repo view --json nameWithOwner,visibility,defaultBranchRef,owner,isInOrganization`.
- The plan: rulesets and environment protection on **private** repos need GitHub Pro (personal) or Team/Enterprise (org). On GitHub Free, private-repo rulesets are saved but **not enforced**. Say so, and rely on the code guards: the required checks, the release workflow's admin check, and the deploy script's tag check.
- Existing rulesets and branch protection: `gh api repos/{owner}/{repo}/rulesets` and `gh api repos/{owner}/{repo}/branches/<default>/protection` (404 means none).
- Existing workflows, `AGENTS.md`/`CLAUDE.md`, `CODEOWNERS`, the PR template, and the release process in `CONTRIBUTING.md`. Adapt to what's there rather than replacing it.
- **Which phase the project is in:** are there release tags (`git ls-remote --tags origin 'v*'`)? Is production deploying from `main` today?

## 1. Ask the team-dependent questions

Present these and wait for answers. Repo settings and rulesets are outward-facing, so get an explicit yes before applying anything:

- **Required approvals on `main`:** 0 for a solo maintainer (GitHub won't let you approve your own PR), 1+ for teams, optionally with code owners.
- **Admin bypass of the `main` rules:** the default is no bypass. Nothing in the release flow needs it. Some solo maintainers want an escape hatch.
- **Protecting `production`:** only for organization repos, where GitHub Actions can be exempted so the release workflow can still move it. On personal repos, the deploy script's tag check guards it instead.

These are fixed, because the release flow depends on them:

- Squash merge only, with the PR title as the commit title and the branch's commit messages as the body. Not the PR description: agent-written descriptions can carry tool attribution lines, which would then land in `main`'s history. `Closes #N` in a commit message still closes the issue.
- Merged branches are deleted. That also removes their Cloudflare Preview when Previews have auto-delete on.
- `main` can't be deleted or force-pushed, and it changes only through PRs passing `ci-ok` and `pr-title`.
- Only admins create, move or delete `v*.*.*` tags, because a tag is a release.

## 2. Apply settings, labels and rulesets

[scripts/setup-repo.sh](scripts/setup-repo.sh) is a dry run by default. Show its output, then run it with `--apply` and the flags for the answers: `--approvals N`, `--code-owners`, `--admin-bypass`, `--protect-production`. It sets the merge settings, creates the PR type labels (`feature`, `fix`, `performance`, `documentation`, `maintenance`, `breaking`) and creates or updates the rulesets in [templates/rulesets/](templates/rulesets/). Details are in [references/rulesets.md](references/rulesets.md).

A required check appears in GitHub's check picker only after it has run once. The script sets the checks by name either way.

## 3. Add the workflows and conventions

| File | Copy to | Does |
|---|---|---|
| [ci.yml](templates/workflows/ci.yml) | `.github/workflows/` | Path-filtered checks in as few jobs as possible, and the always-running `ci-ok` gate. If tests run in Cloudflare Preview builds instead, keep only `ci-ok` |
| [pr-title.yml](templates/workflows/pr-title.yml) | `.github/workflows/` | Checks the title format (`feat: …`, `fix(api): …`, `!` for breaking) and sets the matching label. It's its own workflow, so a title edit doesn't re-run CI |
| [release-notes.yml](templates/release-notes.yml) | `.github/release.yml` | Groups generated release notes by label |
| [AGENTS.md](templates/AGENTS.md) | a section of the project's `AGENTS.md` (and `CLAUDE.md` if it has one) | PR title rule, branch naming, merging, how to release. People and agents follow the same rule |
| [pull_request_template.md](templates/pull_request_template.md) | `.github/` | Summary, testing, screenshots, deploy notes |
| [release.yml](templates/workflows/release.yml) | `.github/workflows/` | **Only once the project releases from tags** (step 4) |

PR titles are the release notes, so the `AGENTS.md` section matters. Titles say what changed for users ("fix: stop duplicate check-ins"), not how ("fix: update handler.ts").

Branch names are free-form apart from `hotfix/X.Y.Z`, which `release.yml` relies on. The AGENTS section suggests `type/short-topic`.

## 4. Phases: early development, then tag releases

**Early development (no releases yet).** `main` is the production branch, and each merge deploys production. Install `ci.yml`, `pr-title.yml`, `.github/release.yml`, the rulesets and the AGENTS section, but not `release.yml`. Use the AGENTS variant without the releasing paragraph.

**Switching to tag releases** (when the user is ready to cut `v0.1.0` or `v1.0.0`). Walk through it as a checklist, and get a yes before each outward-facing step:

1. In `cloudflare-builds.json` (**cf-cicd-pipeline**), set each production Worker's `productionBranch` to `production`, and add `--only-branch production --require-release-tag` to its deploy command. Pages projects: set `productionBranch` to `production`, and include `main` in their previews. Don't apply yet.
2. Add `release.yml`, and update the AGENTS section's releasing paragraph. Merge that PR.
3. Run `cf-builds.mjs apply`. Cloudflare now deploys production from `production`, which doesn't exist yet, so merges to `main` stop deploying production and update the `main` staging Preview instead. Don't create `production` by hand. If it already pointed at the commit you tag, the release would have nothing to push and Cloudflare wouldn't build.
4. Tag and push: `git tag v0.1.0 <sha> && git push origin v0.1.0`. Release creates the notes and creates `production` at the tag. That push starts Cloudflare's first production build from `production`. Confirm it ran with `cf-builds.mjs builds <worker>`.
5. Optionally set `STAGING_HEALTH_URL` (a repository variable) so later releases wait for staging to serve the tagged commit before production moves.

## 5. Releases, hotfixes, rollbacks

- **Release:** `git tag vX.Y.Z && git push origin vX.Y.Z` on `main`, or create a release with a new tag on GitHub's Releases page. `release.yml` then:
  - checks that the tagger is an admin (and deletes a tag pushed by anyone else);
  - checks that the commit is on `main` or `hotfix/*`;
  - runs the optional staging gate;
  - creates the GitHub Release with generated notes, unless one already exists;
  - fast-forwards `production`.
- **Hotfix:** only when `main` has unreleased work that can't ship. Branch `hotfix/X.Y.Z` from the production tag, merge fixes into it by PR, tag on that branch, then PR it back into `main`.
- **Rollback:** Actions → Release → Run workflow with the older tag and `allow_rollback`. Code rolls back; database migrations don't.

No release token is needed. Nothing commits to `main` during a release, and the tag push itself starts the workflow.

## 6. Verify

- `gh api repos/{owner}/{repo}/rulesets` lists the rulesets with `enforcement: active`.
- A test PR shows `ci-ok` and `pr-title` as required. A badly titled PR fails `pr-title`, and fixing the title turns it green and sets the label.
- After the first release: the tag, a GitHub Release with grouped notes, `production` at the tag, and a Cloudflare production build from `production`.

Report anything not enforced (for example a private repo on GitHub Free) as a gap. Don't present it as done.
