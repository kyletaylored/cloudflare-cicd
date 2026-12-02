# Rulesets and repo settings

API: `GET/POST /repos/{owner}/{repo}/rulesets`, `PUT /repos/{owner}/{repo}/rulesets/{id}`. [Rulesets docs](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets).

## Availability

| Repo | Rulesets enforced? |
|---|---|
| Public, any plan | Yes |
| Private, personal on GitHub Free | **No** (configurable, not enforced) |
| Private, personal on GitHub Pro | Yes |
| Private, org on Team / Enterprise | Yes |

Org-level rulesets (across repos) need GitHub Enterprise. So do push rules (file paths and sizes) and branch-name metadata rules. Use repo rulesets plus a CI branch-name check instead.

## `main`

| Rule | Why |
|---|---|
| `deletion`, `non_fast_forward` | No deleting or rewriting the deploy branch |
| `pull_request`: `allowed_merge_methods: ["squash"]`, approvals 0 for a solo maintainer (GitHub won't let you approve your own PR), 1+ with `require_code_owner_review` and `dismiss_stale_reviews_on_push` for teams | Every change is a reviewed PR, one commit each |
| `required_status_checks`: `ci-ok` and `pr-title`, `strict_required_status_checks_policy: false` | One always-running CI gate, plus the title check that release notes depend on. Strict ("branch up to date") forces re-runs on every merge, which costs minutes. Leave it off unless the team needs it |
| Bypass: none by default | Nothing in the release flow writes to `main`. Add admins (`RepositoryRole` 5, `always`) only if the user asks for an escape hatch (`setup-repo.sh --admin-bypass`) |

Optional: `required_linear_history` (squash already gives this), `required_signatures`, and `merge_queue` (org repos; worth it once PRs collide often).

Avoid requiring each Cloudflare `Workers Builds: <worker>` check run. Path-skipped Workers never post one and block the PR. Gate them through `ci-ok` if needed (see cf-cicd-pipeline `references/monorepo.md`).

## `release-tags` (target: tag)

`ref_name.include: ["refs/tags/v*.*.*"]`, rules `creation`, `update`, `deletion`, admin bypass `always`. Only admins create release tags (the admin bypass is what lets them), and nobody else moves or deletes one. Because pushing a tag is the release, this ruleset is the control on who ships. `release.yml`'s first check backs it up on plans where rulesets aren't enforced: it deletes a tag pushed by a non-admin.

## `production` (organization repos only)

On personal repos, leave it unprotected and guard it in code:

- `release.yml` is the only writer: fast-forward normally, force push for rollback.
- Production builds refuse a commit with no release tag.

Personal repos can't list GitHub Actions as a bypass actor, so a ruleset there would block `release.yml` itself.

In an organization, `setup-repo.sh --protect-production` adds [../templates/rulesets/production.json](../templates/rulesets/production.json). It restricts updates, deletions and force pushes, with the GitHub Actions integration (`actor_id` 15368, `Integration`, `always`) as the only bypass. Rollback still works because the bypass covers force pushes. Create the ruleset after the first release, once `production` exists.

## Repository settings

`gh api -X PATCH repos/{owner}/{repo}` with:

```json
{
  "allow_squash_merge": true, "allow_merge_commit": false, "allow_rebase_merge": false,
  "squash_merge_commit_title": "PR_TITLE", "squash_merge_commit_message": "COMMIT_MESSAGES",
  "delete_branch_on_merge": true, "allow_auto_merge": true, "allow_update_branch": true
}
```

Also worth turning on: secret scanning and push protection (public repos, or GitHub Advanced Security), Dependabot alerts and security updates, and **Actions → General → Fork pull request workflows** requiring approval for outside contributors on public repos.

## Environments (optional)

`staging` and `production` environments hold environment-scoped secrets and, for GitHub Actions deploys (cf-cicd-pipeline pattern C), required reviewers and deployment branch/tag rules (`production`: tags `v*.*.*` only). Required reviewers on private repos need a paid plan.
