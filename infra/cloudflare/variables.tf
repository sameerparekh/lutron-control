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

variable "google_identity_provider_id" {
  description = "ID of the Google login (Zero Trust identity provider) Access offers. It is shared by several apps and managed outside this repo, so lutron-control only references it. CI passes the ACCESS_GOOGLE_IDP_ID repo variable."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", var.google_identity_provider_id))
    error_message = "google_identity_provider_id must be the identity provider's UUID (Zero Trust > Settings > Authentication)."
  }
}
