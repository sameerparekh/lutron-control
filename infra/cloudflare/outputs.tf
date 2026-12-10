output "tunnel_id" {
  description = "ID of the lutron-control tunnel."
  value       = cloudflare_zero_trust_tunnel_cloudflared.lutron.id
}

output "tunnel_token" {
  description = "Token for `cloudflared tunnel run` on the LAN host. Read it with `terraform output -raw tunnel_token`."
  value       = data.cloudflare_zero_trust_tunnel_cloudflared_token.lutron.token
  sensitive   = true
}

output "url" {
  description = "Public URL, behind Cloudflare Access."
  value       = "https://${var.hostname}/"
}

output "access_aud" {
  description = "Access application audience tag (for validating the Cf-Access-Jwt-Assertion header, if the app ever does)."
  value       = cloudflare_zero_trust_access_application.lutron.aud
}

output "google_oauth_redirect_uri" {
  description = "Authorized redirect URI to set on the Google OAuth client: https://<team>.cloudflareaccess.com/cdn-cgi/access/callback."
  value       = cloudflare_zero_trust_access_identity_provider.google.config.redirect_url
}
