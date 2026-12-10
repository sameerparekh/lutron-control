# A dedicated tunnel for lutron-control. The WifiHaven tunnel on the same host is not managed
# here and nothing in this config reads or changes it.

data "cloudflare_zone" "this" {
  filter = {
    name = var.zone_name
  }
}

resource "random_bytes" "tunnel_secret" {
  length = 32
}

resource "cloudflare_zero_trust_tunnel_cloudflared" "lutron" {
  account_id    = var.cloudflare_account_id
  name          = "lutron-control"
  config_src    = "cloudflare" # remotely managed: ingress comes from the config below
  tunnel_secret = random_bytes.tunnel_secret.base64
}

resource "cloudflare_zero_trust_tunnel_cloudflared_config" "lutron" {
  account_id = var.cloudflare_account_id
  tunnel_id  = cloudflare_zero_trust_tunnel_cloudflared.lutron.id

  config = {
    ingress = [
      {
        hostname = var.hostname
        service  = var.origin_service
      },
      {
        # Anything else that reaches this tunnel gets a 404.
        service = "http_status:404"
      },
    ]
  }
}

resource "cloudflare_dns_record" "lutron" {
  zone_id = data.cloudflare_zone.this.zone_id
  name    = var.hostname
  type    = "CNAME"
  content = "${cloudflare_zero_trust_tunnel_cloudflared.lutron.id}.cfargotunnel.com"
  proxied = true
  ttl     = 1 # automatic; required for proxied records
  comment = "lutron-control tunnel (managed by Terraform in sameerparekh/lutron-control)"

  lifecycle {
    precondition {
      condition     = endswith(var.hostname, ".${var.zone_name}") && !strcontains(var.hostname, "REPLACE_ME")
      error_message = "hostname must be a real name inside zone_name (fill in terraform.tfvars)."
    }
  }
}

# Sign-in with Google. The policy below still decides who gets in: a Google login only proves which
# email the visitor owns. The OAuth client is created outside this repo; its redirect URI is the
# google_oauth_redirect_uri output.
resource "cloudflare_zero_trust_access_identity_provider" "google" {
  account_id = var.cloudflare_account_id
  name       = "Google (lutron-control)"
  type       = "google"

  config = {
    client_id     = var.google_oauth_client_id
    client_secret = var.google_oauth_client_secret
  }
}

resource "cloudflare_zero_trust_access_policy" "allow_listed_emails" {
  account_id = var.cloudflare_account_id
  name       = "lutron-control: allow-listed emails"
  decision   = "allow"

  include = [for email in var.allowed_emails : {
    email = {
      email = email
    }
  }]
}

resource "cloudflare_zero_trust_access_application" "lutron" {
  account_id       = var.cloudflare_account_id
  name             = "lutron-control"
  type             = "self_hosted"
  domain           = var.hostname
  session_duration = var.access_session_duration

  destinations = [{
    type = "public"
    uri  = var.hostname
  }]

  policies = [{
    id         = cloudflare_zero_trust_access_policy.allow_listed_emails.id
    precedence = 1
  }]

  # Google is the only login offered, so Access skips its chooser and goes straight to Google.
  allowed_idps              = [cloudflare_zero_trust_access_identity_provider.google.id]
  auto_redirect_to_identity = true

  app_launcher_visible = false
}

data "cloudflare_zero_trust_tunnel_cloudflared_token" "lutron" {
  account_id = var.cloudflare_account_id
  tunnel_id  = cloudflare_zero_trust_tunnel_cloudflared.lutron.id
}
