# cloudflare-cicd

A Claude Code plugin for running CI/CD of Cloudflare Workers (and Pages) from GitHub. It helps the agent:

- decide with the user what runs on Workers Builds and what runs on GitHub Actions;
- keep Cloudflare's build settings in the repo;
- give every branch a Worker Preview and `main` a staging Preview;
- release production by pushing a tag, with no release button;
- set up the GitHub side.

Datadog reporting is optional.

See [DESIGN.md](DESIGN.md) for the decisions behind it.

## Skills

All skills share the `cf-cicd-` prefix.

| Skill | Use it for |
|---|---|
| [`cf-cicd-pipeline`](skills/cf-cicd-pipeline/SKILL.md) | Where builds run (the skill asks, with costs), Worker Previews and staging, Builds and Pages settings as code (`cf-builds.mjs` + `cloudflare-builds.json`), early-development vs tag-release production, a step runner with a production guard (`ci-run.mjs`), Pages vs Workers static assets, monorepos |
| [`cf-cicd-github`](skills/cf-cicd-github/SKILL.md) | Trunk + tag releases (Gitflow optional), rulesets for `main`, release tags and (in orgs) `production`, PR title check with labels, generated release notes, tag-driven `release.yml`, AGENTS.md conventions, the switch from deploy-on-merge to tag releases |
| [`cf-cicd-datadog`](skills/cf-cicd-datadog/SKILL.md) | **Optional.** Datadog CI Visibility pipelines and DORA deployments for Workers Builds and Pages, as a `ci-run.mjs` reporter built on the official SDK |

The skills defer to Cloudflare's official skills for Wrangler and `cf` details. Install those too:

```bash
claude plugin marketplace add cloudflare/skills
```

## Install

```bash
claude plugin marketplace add kyletaylored/cloudflare-cicd
```

```bash
claude plugin install cloudflare-cicd@cloudflare-cicd
```

Or, inside Claude Code: `/plugin marketplace add kyletaylored/cloudflare-cicd`, then `/plugin install cloudflare-cicd@cloudflare-cicd`.

## What's in each skill

```
skills/
  cf-cicd-pipeline/
    scripts/cf-builds.mjs                pull | plan | apply | previews | build | wait | logs | builds | live | limits
    scripts/ci-run.mjs, ci-lib.mjs       step runner, branch gate, release-tag guard, versions, pluggable reporters
    templates/cloudflare-builds.json     example: API + staging backend + web Workers, and a Pages project
    templates/workflows/                 Builds config sync, everything-in-GitHub deploys
    references/                          cost model, Builds API, releases, Previews and staging, monorepos
  cf-cicd-github/
    scripts/setup-repo.sh                dry run by default; --apply sets merge settings, labels and rulesets
    templates/rulesets/                  main, release-tags, production (org repos)
    templates/workflows/                 ci.yml, pr-title.yml, release.yml
    templates/                           release-notes.yml (.github/release.yml), AGENTS.md section, PR template
    references/                          branching models, rulesets
  cf-cicd-datadog/                       optional
    scripts/dd-ci.mjs                    ci-run reporter + CI Visibility/DORA client (SDK) + datadog-ci uploads
    references/event-model.md            payload schemas
```

Scripts run on Node 18+. The workflow templates use Node 26. Only the Datadog reporter has a dependency (`@datadog/datadog-api-client`), and only projects that turn it on install it.
