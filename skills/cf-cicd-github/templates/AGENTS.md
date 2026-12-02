<!-- Add this section to the project's AGENTS.md (and CLAUDE.md, if the project uses one). Adjust the release section to the project's phase. -->

## Branches, PRs and releases

**Pull request titles become the release notes.** Every PR title needs a type and a description of what changed for users, not how:

- `feat: add password reset to the account page`
- `fix(api): stop duplicate check-ins on slow networks`
- `feat!: remove the v1 API` (`!` marks a breaking change)

Types: `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `build`, `ci`, `chore`, `revert`. Write "fix: stop duplicate check-ins", not "fix: update handler.ts". The `pr-title` check enforces the format and labels the PR, and the label decides which section of the release notes it lands in. Fix the title in the PR before merging; it can't be changed after the release.

**Branches:** short-lived, from `main`, named `type/short-topic` (`fix/duplicate-checkins`). The one required name is `hotfix/X.Y.Z` for a hotfix branch cut from a release tag.

**Merging:** squash merge only. The PR title becomes the commit title on `main`, and the branch's commit messages become its body.

**Releasing:** push a `vX.Y.Z` tag on `main` (`git tag v1.4.0 && git push origin v1.4.0`). The Release workflow checks it, creates the GitHub Release from the merged PR titles, and moves `production` to the tag, which deploys it. Only repository admins can push release tags. Never push to `production` directly. Agents: pushing a release tag deploys production, so ask before every one, and never push a tag on your own initiative.

<!-- Early development (no releases yet): replace the Releasing paragraph with:
**Releasing:** there are no releases yet. Merging to `main` deploys production, so agents ask before merging any PR. -->
