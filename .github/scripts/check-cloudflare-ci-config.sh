#!/usr/bin/env bash
# Fails the Cloudflare Terraform job, naming every missing secret or variable at once, instead of
# letting terraform stop at the first one (docs/process/no-dark-by-default.md).
set -euo pipefail

missing=()
[[ -n "${TF_API_TOKEN:-}" ]] || missing+=("secret TF_API_TOKEN (HCP Terraform team or user token)")
[[ -n "${CLOUDFLARE_API_TOKEN:-}" ]] || missing+=("secret CLOUDFLARE_API_TOKEN (scoped token, see infra/cloudflare/README.md)")
[[ -n "${TF_CLOUD_ORGANIZATION:-}" ]] || missing+=("variable TF_CLOUD_ORGANIZATION (HCP Terraform organization name)")
[[ -n "${TF_VAR_cloudflare_account_id:-}" ]] || missing+=("variable CLOUDFLARE_ACCOUNT_ID (32-character account ID)")
[[ -n "${TF_VAR_allowed_emails:-}" ]] || missing+=("variable ACCESS_ALLOWED_EMAILS (JSON list of emails)")

if ((${#missing[@]})); then
  echo "Missing repository configuration (Settings > Secrets and variables > Actions):" >&2
  printf '  - %s\n' "${missing[@]}" >&2
  exit 1
fi
echo "All Cloudflare CI secrets and variables are set."
