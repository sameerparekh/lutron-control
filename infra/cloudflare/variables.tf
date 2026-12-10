variable "cloudflare_account_id" {
  description = "Cloudflare account that owns the zone, the tunnel and Access. CI passes it from the CLOUDFLARE_ACCOUNT_ID repo variable."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-f]{32}$", var.cloudflare_account_id))
    error_message = "cloudflare_account_id must be the 32-character hex account ID from the dashboard."
  }
}

variable "zone_name" {
  description = "Cloudflare zone (domain) the public hostname lives in, e.g. example.com."
  type        = string
}

variable "hostname" {
  description = "Public hostname for the status page, inside zone_name, e.g. lutron.example.com."
  type        = string
}

variable "origin_service" {
  description = "Where cloudflared on the LAN host reaches the app. compose.yaml publishes it on HTTP_PORT (8090 on plex)."
  type        = string
  default     = "http://localhost:8090"
}

variable "allowed_emails" {
  description = "Emails Cloudflare Access lets in. Kept out of this public repo and its Actions logs: CI passes the ACCESS_ALLOWED_EMAILS repo secret (a JSON list), and sensitive keeps plan output from printing it."
  type        = list(string)
  sensitive   = true

  validation {
    condition     = length(var.allowed_emails) > 0 && alltrue([for e in var.allowed_emails : can(regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", e))])
    error_message = "allowed_emails must be a non-empty list of email addresses."
  }
}

variable "access_session_duration" {
  description = "How long an Access login lasts before the user must sign in again."
  type        = string
  default     = "24h"
}

variable "google_oauth_client_id" {
  description = "Client ID of the Google OAuth client Access signs users in with (Google Cloud > APIs & Services > Credentials). CI passes the GOOGLE_OAUTH_CLIENT_ID repo secret."
  type        = string
  sensitive   = true

  validation {
    condition     = endswith(var.google_oauth_client_id, ".apps.googleusercontent.com")
    error_message = "google_oauth_client_id must be a Google OAuth client ID ending in .apps.googleusercontent.com."
  }
}

variable "google_oauth_client_secret" {
  description = "Secret of that Google OAuth client. CI passes the GOOGLE_OAUTH_CLIENT_SECRET repo secret."
  type        = string
  sensitive   = true
}
