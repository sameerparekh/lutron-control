terraform {
  # 1.10+ for use_lockfile (S3-native locking, no DynamoDB).
  required_version = ">= 1.10"

  # State lives in a private Cloudflare R2 bucket through R2's S3-compatible API, so CI plan (PRs)
  # and apply (main) share it. Locking: use_lockfile writes a .tflock object with a conditional
  # PUT (If-None-Match), which R2 supports:
  # https://developers.cloudflare.com/r2/api/s3/conditional-operations/
  # Settings per https://developers.cloudflare.com/terraform/advanced-topics/remote-backend/.
  # The endpoint and credentials come from the environment, so no account ID or key is committed:
  #   AWS_ENDPOINT_URL_S3=https://<account_id>.r2.cloudflarestorage.com
  #   AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY = an R2 API token scoped to this bucket
  # The state holds secrets (tunnel secret and token, Google OAuth client secret): keep the bucket
  # private and its token scoped to it.
  backend "s3" {
    bucket = "lutron-terraform-state"
    key    = "infra/cloudflare/terraform.tfstate"
    region = "auto"

    use_lockfile                = true
    use_path_style              = true
    skip_credentials_validation = true
    skip_metadata_api_check     = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    skip_s3_checksum            = true
  }

  required_providers {
    cloudflare = {
      source = "cloudflare/cloudflare"
      # 5.8.2+ has the cloudflare_zero_trust_tunnel_cloudflared_token data source.
      version = ">= 5.8.2, < 6.0.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}

# Reads CLOUDFLARE_API_TOKEN from the environment. The permissions it needs are in README.md.
provider "cloudflare" {}
