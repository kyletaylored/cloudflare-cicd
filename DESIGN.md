# cloudflare-cicd: design decisions

Status: reviewed and implemented, December 2026.

## Goal

Give an agent enough to set up and run CI/CD for Cloudflare Workers (and Pages) from GitHub. That means:

- choosing where builds run;
- keeping Cloudflare's build settings in the repo;
- releasing production from tags;
- protecting the GitHub repo;
- optionally reporting builds to Datadog.

## Decisions

| # | Topic | Decision |
|---|---|---|
| 1 | Packaging | A plugin repo (`kyletaylored/cloudflare-cicd`), installed with `/plugin`. MIT license, author Kyle Taylor. |
| 2 | Skills | Three skills with a shared prefix: `cf-cicd-pipeline`, `cf-cicd-github`, `cf-cicd-datadog`. |
| 3 | Branch model | Trunk + tag releases: short-lived branches → `main` → tags release to production. Gitflow is documented, not the default. |
| 4 | Node | Workflow templates use Node 26 (current LTS). Scripts run on Node 18+. |
| 5 | Builds model | Build on **Worker Previews**. `cf-builds.mjs` manages each Worker's build configuration: production branch, commands, root directory, watch paths, build caching, `previews_enabled`, the Previews base config, and per-Preview `auto_build`/`auto_delete`. Preview runtime settings live in each Worker's Wrangler `previews` block; Base secrets are set with `wrangler preview base-config secret put`. The legacy triggers API is dropped. |
| 6 | Staging | Staging is each Worker's **`main` Preview**. Workers that others call through service bindings also get a deployed `-staging` Wrangler environment for `previews.services` to point at, because Previews can't bind to another Worker's Preview. |
| 7 | Environment names | Production branch → `production`, `main` → `staging`, other branches → `preview` (`DEPLOY_ENV`). `--env-map` overrides. |
| 8 | Project phases | **Early development:** `main` is the production branch; merges deploy production with no tag check. **After the first release** (`v0.1.0` or `v1.0.0`): the skill walks through switching the production branch to `production`, turning on the tag check, and adding the release workflow and tag ruleset; `main` becomes the staging Preview. |
| 9 | Releases | **Pushing a `vX.Y.Z` tag is the release; no manual workflow.** `release.yml` runs on the tag and: checks the tagger is an admin and the commit is on `main` or `hotfix/*`; optionally (off by default) checks that staging serves that commit and its health URL responds; creates the GitHub Release (skipped if one exists); moves `production` to the tag, which Cloudflare deploys. The deploy script refuses untagged commits. Rollback: run Release by hand with an older tag. `cut-release.yml` and `RELEASE_TOKEN` are removed. GitHub Actions deploys (pattern C) are documented as an alternative; API builds at a commit (pattern B) are dropped. |
| 10 | Release notes | GitHub generates them from merged PR titles, grouped by label (`.github/release.yml`). No `CHANGELOG.md`. |
| 11 | PR titles | Conventional-style prefix + user-facing description (`feat: add password reset`, `fix: stop duplicate check-ins`). A CI job checks the format and applies the matching label. The rule goes into the project's `AGENTS.md` (and `CLAUDE.md` if used). |
| 12 | Branch names | Free-form; no CI check. `AGENTS.md` suggests `type/short-topic`. Only `hotfix/X.Y.Z` is required, since `release.yml` relies on it. |
| 13 | Where work runs | **The skill asks** whoever sets up the repo, presenting three options with costs: checks in GitHub + deploys in Cloudflare; everything in Cloudflare (tests in the Preview build, GitHub only runs the `ci-ok` gate); everything in GitHub. It recommends based on repo visibility, Cloudflare plan and test duration (GitHub for public repos). |
| 14 | Repo rules | **Fixed:** squash-only with the PR title as the commit title; delete merged branches; `main` needs a PR passing `ci-ok`, with no deletion or force push; only admins create, move or delete `v*.*.*` tags. **The skill asks:** required approvals (0 solo, 1+ teams, code owners); whether admins may bypass `main` (default no); protecting `production` (org repos only). It warns when rules won't be enforced (private personal repos on GitHub Free). |
| 15 | Pages | Supported as a first-class option, not legacy. The skill compares costs: Pages static requests and bandwidth are free (builds counted per build); a Worker with static assets bills requests that run Worker code and uses Builds minutes. Mostly static sites → Pages; sites needing Worker-only features → Workers. Check numbers against current pricing. |
| 16 | Observability | Optional. `ci-run.mjs` and the production guard have no vendor code; reporting is a `--reporter` module. Datadog is the only reporter shipped. |
| 17 | Datadog reporter | Uses the official SDK (`@datadog/datadog-api-client`) for pipeline events and DORA, loaded only when the reporter is on; projects add it as a dev dependency. Pipeline ID = Cloudflare build ID. Reporter only: the build-events Worker is removed. |
| 18 | Versions | `RELEASE_VERSION` = the release tag; otherwise `<last tag>-dev+<short sha>`, or `0.0.0-dev+<short sha>` before any release. |
| 19 | Cloudflare's skills | Point to `cloudflare/skills` for Wrangler, `cf` and Workers details; don't copy them. |

## Unverified behavior

Test on one real project before relying on it:

1. ~~Build-configuration API: fields returned by `GET /builds/workers/{tag}`.~~ Verified on edgewrath (December 2026): reads return `git_repository.branch`, both settings blocks, `path_includes`, `root_directory`, `build_caching_enabled` and secret flags as `cf-builds.mjs` expects, and a `PATCH` of `previews_base_config` (commands, watch paths, a new build secret) applied cleanly, with `plan` showing no drift afterwards. Base-config changes don't reach existing Previews unless `--update-existing-previews` is passed; with it, the existing Previews' commands, watch paths and secrets were confirmed updated. Connecting a new Worker (`POST /builds/workers`) and production-branch changes are still untested.
2. The phase switch: after the production branch changes from `main` to `production` (which doesn't exist yet), check that the next push to `main` creates a `main` Preview, and that `release.yml` creating `production` at the first tag starts a production build.
3. Whether a Preview's `auto_build: false` stops pushes from building it.
4. The Workers Build dashboard URL format used for links.
5. Watch paths with a root directory set: matched from the repo root or from the root directory.
6. The `wrangler d1 migrations apply --preview` flag used in the example Preview command, against the project's Wrangler version.

## Not in scope

- GitLab, and CI providers other than GitHub Actions.
- Creating Cloudflare or GitHub tokens. The skills list what's needed; the user creates them.
- Observability tools other than Datadog. The reporter interface is the extension point.

## Implementation status

All 19 decisions are implemented in the skills, scripts and templates. Tested against mocked Cloudflare APIs, and with the real Datadog SDK with its HTTP layer intercepted; not yet on a real Cloudflare account (see Unverified behavior).
