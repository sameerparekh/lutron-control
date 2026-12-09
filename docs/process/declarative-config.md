# Prefer declarative config over dashboard toggles

Anything that can be configured in the repo is configured there, not by clicking in a settings UI.

- **Branch protection and merge settings:** `scripts/branch-protection.sh`. Change the script and re-run it.
- **CI:** `.github/workflows/`.
- **Deployment:** the compose file and the deploy script. Host-specific values live in the host's `.env`, documented in `.env.example`.
- When someone reports changing something by hand, encode that change in the repo in the same PR.
