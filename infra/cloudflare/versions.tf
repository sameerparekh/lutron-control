terraform {
  required_version = ">= 1.6"

  # State lives in HCP Terraform so CI plan (PRs) and apply (main) share it. Execution mode is
  # Local: HCP only stores state and the lock; the plan runs in the GitHub runner (or your shell)
  # with CLOUDFLARE_API_TOKEN. The organization comes from TF_CLOUD_ORGANIZATION.
  cloud {
    workspaces {
      name = "lutron-control-cloudflare"
    }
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
