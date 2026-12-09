# Non-secret settings, reviewed in PRs. The account ID and the email allow-list come from repo
# variables in CI (TF_VAR_cloudflare_account_id, TF_VAR_allowed_emails); see README.md.
zone_name      = "REPLACE_ME.example"
hostname       = "lutron.REPLACE_ME.example"
origin_service = "http://localhost:8090"
