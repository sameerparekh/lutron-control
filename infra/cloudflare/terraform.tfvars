# Non-secret settings, reviewed in PRs. The account ID and the email allow-list come from a repo
# variable and a repo secret in CI (TF_VAR_cloudflare_account_id, TF_VAR_allowed_emails); see README.md.
zone_name      = "brenn.app"
hostname       = "lutron.brenn.app"
origin_service = "http://localhost:8090"
