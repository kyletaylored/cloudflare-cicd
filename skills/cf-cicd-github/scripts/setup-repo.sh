#!/usr/bin/env bash
# Apply merge settings, PR labels and rulesets for a trunk + tag-release repo.
#
#   setup-repo.sh [--repo owner/name] [--approvals N] [--code-owners] [--admin-bypass]
#                 [--protect-production] [--check NAME]... [--apply]
#
# Without --apply it prints what it would change and exits (dry run).
# Ask the user for the team-dependent choices before applying:
#   --approvals N          required approving reviews on main (0 for a solo maintainer,
#                          who can't approve their own PRs; 1+ for teams)
#   --code-owners          also require review from CODEOWNERS
#   --admin-bypass         let repository admins bypass the main ruleset (default: no bypass)
#   --protect-production   ruleset on `production` that only GitHub Actions can update
#                          (organization repos only: personal repos can't exempt Actions)
#   --check NAME           required status check on main (default: ci-ok and pr-title); repeatable
# Needs: gh (authenticated as a repo admin), node (to edit the JSON templates).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
templates="$here/../templates/rulesets"
repo=""
apply=false
approvals=0
code_owners=false
admin_bypass=false
protect_production=false
checks=()

while [ $# -gt 0 ]; do
  case "$1" in
    --repo) repo="$2"; shift 2 ;;
    --apply) apply=true; shift ;;
    --approvals) approvals="$2"; shift 2 ;;
    --code-owners) code_owners=true; shift ;;
    --admin-bypass) admin_bypass=true; shift ;;
    --protect-production) protect_production=true; shift ;;
    --check) checks+=("$2"); shift 2 ;;
    -h|--help) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done
[ ${#checks[@]} -eq 0 ] && checks=(ci-ok pr-title)
[ -z "$repo" ] && repo="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"

info="$(gh repo view "$repo" --json visibility,defaultBranchRef,isInOrganization --jq '[.visibility, .defaultBranchRef.name, .isInOrganization] | @tsv')"
IFS=$'\t' read -r visibility default_branch in_org <<< "$info"
[ "$(gh api "repos/$repo" --jq .permissions.admin)" = "true" ] || { echo "You need admin on $repo to change settings and rulesets." >&2; exit 1; }

echo "Repository: $repo ($visibility, default branch $default_branch, org: $in_org)"
if [ "$visibility" = "PRIVATE" ] && [ "$in_org" = "false" ]; then
  echo "Note: rulesets on a private personal repo are enforced only on GitHub Pro. On GitHub Free they're saved but not enforced."
fi
if $protect_production && [ "$in_org" = "false" ]; then
  echo "--protect-production needs an organization repo (personal repos can't exempt GitHub Actions, so release.yml couldn't move production). Skipping it." >&2
  protect_production=false
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

checks_json="$(printf '%s\n' "${checks[@]}" | node -e 'const l=require("fs").readFileSync(0,"utf8").trim().split("\n");console.log(JSON.stringify(l.map(c=>({context:c}))))')"
node -e '
  const fs = require("fs")
  const [src, dst, approvals, codeOwners, bypass, checks] = process.argv.slice(1)
  const r = JSON.parse(fs.readFileSync(src, "utf8"))
  for (const rule of r.rules) {
    if (rule.type === "pull_request") {
      rule.parameters.required_approving_review_count = Number(approvals)
      rule.parameters.dismiss_stale_reviews_on_push = Number(approvals) > 0
      rule.parameters.require_code_owner_review = codeOwners === "true"
    }
    if (rule.type === "required_status_checks") rule.parameters.required_status_checks = JSON.parse(checks)
  }
  r.bypass_actors = bypass === "true" ? [{ actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" }] : []
  fs.writeFileSync(dst, JSON.stringify(r, null, 2) + "\n")
' "$templates/main.json" "$tmp/main.json" "$approvals" "$code_owners" "$admin_bypass" "$checks_json"
cp "$templates/release-tags.json" "$tmp/release-tags.json"
rulesets=(main release-tags)
if $protect_production; then cp "$templates/production.json" "$tmp/production.json"; rulesets+=(production); fi

settings='{"allow_squash_merge":true,"allow_merge_commit":false,"allow_rebase_merge":false,"squash_merge_commit_title":"PR_TITLE","squash_merge_commit_message":"COMMIT_MESSAGES","delete_branch_on_merge":true,"allow_auto_merge":true,"allow_update_branch":true}'
# name|color|description: the labels pr-title.yml sets and .github/release.yml groups by.
labels=(
  "feature|1d76db|feat: a new capability"
  "fix|d73a4a|fix: a bug fix"
  "performance|5319e7|perf: faster or lighter"
  "documentation|0075ca|docs: documentation only"
  "maintenance|cfd3d7|refactor, test, build, ci, chore or revert"
  "breaking|b60205|a breaking change (! in the PR title)"
)

echo
echo "Repository settings (PATCH repos/$repo):"
echo "  $settings"
echo "Labels: $(printf '%s\n' "${labels[@]}" | cut -d'|' -f1 | paste -sd, -)"
for name in "${rulesets[@]}"; do
  id="$(gh api "repos/$repo/rulesets" --jq ".[] | select(.name == \"$name\") | .id" 2>/dev/null || true)"
  if [ -n "$id" ]; then echo "Ruleset \"$name\": update existing (id $id)"; else echo "Ruleset \"$name\": create"; fi
  sed 's/^/  /' "$tmp/$name.json"
done

if ! $apply; then
  echo
  echo "Dry run. Re-run with --apply to make these changes."
  exit 0
fi

echo
gh api -X PATCH "repos/$repo" --input - <<< "$settings" >/dev/null
echo "Updated repository settings."
for l in "${labels[@]}"; do
  IFS='|' read -r name color desc <<< "$l"
  gh label create "$name" --repo "$repo" --color "$color" --description "$desc" --force >/dev/null
done
echo "Created or updated labels."
for name in "${rulesets[@]}"; do
  id="$(gh api "repos/$repo/rulesets" --jq ".[] | select(.name == \"$name\") | .id" 2>/dev/null || true)"
  if [ -n "$id" ]; then
    gh api -X PUT "repos/$repo/rulesets/$id" --input "$tmp/$name.json" >/dev/null
    echo "Updated ruleset \"$name\"."
  else
    gh api -X POST "repos/$repo/rulesets" --input "$tmp/$name.json" >/dev/null
    echo "Created ruleset \"$name\"."
  fi
done
echo
gh api "repos/$repo/rulesets" --jq '.[] | "  \(.name): \(.enforcement) (\(.target))"'
