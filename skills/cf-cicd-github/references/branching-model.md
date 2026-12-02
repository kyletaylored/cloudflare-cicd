# Branching models

## Default: trunk + tag releases

```
fix/duplicate-checkins ──PR "fix: stop duplicate check-ins" (squash)──▶ main ══ staging (main Preview)
stack: layer-2 ──PR──▶ layer-1 ──PR──▶ main                    (gh stack, merged bottom-up)
main ──git push tag v1.4.0──▶ release.yml ──▶ production ══ prod
hotfix/1.4.1 (from v1.4.0) ──PR fixes──▶ hotfix/1.4.1 ──tag v1.4.1──▶ production, then PR ──▶ main
```

Before the first release, `main` is production itself: each merge deploys, and there are no tags yet. See the phases in the skill.

Rules:

1. Branch from `origin/main`. Names are free-form; suggest `type/short-topic` (`fix/duplicate-checkins`) in `AGENTS.md`. Only `hotfix/X.Y.Z` is required, because `release.yml` accepts tags from `main` and `hotfix/*`.
2. PR titles carry a type and a user-facing description (`feat: …`, `fix(scope): …`, `!` for breaking). `pr-title.yml` enforces it and labels the PR.
3. One squash commit per PR on `main`, titled by the PR title, so `git log v1.3.0..v1.4.0` reads like the release notes.
4. Release notes are generated from merged PR titles, grouped by label (`.github/release.yml`). There's no hand-edited changelog.
5. `main` is always deployable to staging. Release by pushing a tag on `main` once staging looks right.
6. Hotfix only when `main` holds unreleased work that can't ship. Otherwise fix on `main` and tag a patch release.
7. Never push `production` by hand. It moves through `release.yml`, and production builds refuse untagged commits.
8. Multi-PR work that builds on itself (migration → API → UI) is a stacked PR (`gh stack`), each layer with its own tests.

Versioning: SemVer `vX.Y.Z`, starting at `v0.1.0` (or `v1.0.0` for a launch). Use pre-releases (`v1.5.0-rc.1`) only if the project needs them; the release-tags ruleset and `release.yml` patterns then need `v*`. Separate artifacts (a desktop app, firmware) get prefixed tags (`desktop/v1.2.0`) so they never start the web release.

## Alternative: Gitflow

Set this up only if the user asks for it: a team with scheduled releases, or a QA phase on a frozen branch.

| Branch | From | Merges into | Deploys |
|---|---|---|---|
| `develop` (default branch) | `main` | `release/*` | Staging |
| work branches | `develop` | `develop` | Preview |
| `release/X.Y.Z` | `develop` | `main` and back into `develop` | QA/preview environment |
| `main` | | | Production, built from tags on `main` |
| `hotfix/X.Y.Z` | `main` (tag) | `main` and `develop` | |

Mapping onto Cloudflare: the staging trigger listens to `develop`, a QA trigger to `release/*`, and production to `main`, or `production` with pattern A. With pattern A, `release.yml` refuses tags not on `main`. The extra long-lived branches mean more builds (every `release/*` push) and double merges. Watch paths and branch patterns matter more here.

Rulesets for Gitflow: protect `develop` and `main` (PR + `ci-ok`), and `release/*` (PR, no deletion until merged), plus the same release-tags ruleset.

## Picking

- One maintainer or a small team, continuous delivery: trunk + tags.
- Several teams, release trains, a long QA freeze: Gitflow, or trunk + release branches (`release/1.4` cut from `main` for stabilization, with fixes cherry-picked).
