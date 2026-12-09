# Cloudflare: public, login-protected access to the status page

Terraform here gives lutron-control its own Cloudflare Tunnel, a public hostname routed through it to the app on plex, and a Cloudflare Access application that only lets allow-listed emails in.

| file | what |
|---|---|
| `versions.tf` | Terraform and provider versions, HCP Terraform workspace `lutron-control-cloudflare`. |
| `main.tf` | Tunnel `lutron-control`, its ingress (hostname → `origin_service`, everything else 404), the proxied CNAME, the Access policy and application. |
| `variables.tf`, `terraform.tfvars` | Inputs. Zone, hostname and origin are committed; the account ID comes from a repo variable and the email allow-list from a repo secret. |
| `outputs.tf` | `tunnel_token` (sensitive), `tunnel_id`, `url`, `access_aud`. |
| `host/` | How plex runs cloudflared for this tunnel: `compose.yaml` (container) or `cloudflared-lutron-control.service` (systemd). |

The WifiHaven tunnel on the same host is not in this config. Terraform only manages the resources it creates, so `plan` and `apply` never read or change WifiHaven's tunnel, DNS records or Access apps.

## How it runs

- **State:** HCP Terraform, workspace `lutron-control-cloudflare` in the organization named by `TF_CLOUD_ORGANIZATION`, execution mode **Local**. HCP only stores state and the lock; Terraform runs in GitHub Actions (or your shell) with the Cloudflare token.
- **CI:** `.github/workflows/cloudflare.yml`, triggered by changes under `infra/cloudflare/`. Every PR gets `fmt`/`validate`; same-repo PRs also get `plan`, printed in the job summary. A merge to `main` runs `apply`. Jobs share one concurrency group, so two runs never touch state at once.
- If a secret or variable is missing, the job fails and lists every missing one.

## One-time setup

1. **HCP Terraform:** in your organization, create workspace `lutron-control-cloudflare` (CLI-driven workflow) and set *Settings → General → Execution mode* to **Local**. Create a team or user API token that can write state there.
2. **Cloudflare Zero Trust:** the account needs a Zero Trust organization (team domain), which it already has if WifiHaven uses Access. Under *Settings → Authentication* make sure a login method that works with plain emails is on. One-time PIN works for any email; a Google login also works for the Gmail addresses.
3. **Cloudflare API token:** *My Profile → API Tokens → Create Token → Custom token*, with:

   | scope | permission | access |
   |---|---|---|
   | Account | Cloudflare Tunnel | Edit |
   | Account | Access: Apps and Policies | Edit |
   | Zone | DNS | Edit |
   | Zone | Zone | Read |

   *Account Resources:* include only your account. *Zone Resources:* include only the zone in `terraform.tfvars`. Leave *Client IP Address Filtering* empty (GitHub-hosted runners have no fixed IPs); set a TTL if you want the token to expire.
4. **GitHub repo** (*Settings → Secrets and variables → Actions*):

   | kind | name | value |
   |---|---|---|
   | secret | `CLOUDFLARE_API_TOKEN` | the token from step 3 |
   | secret | `TF_API_TOKEN` | the HCP Terraform token from step 1 |
   | variable | `TF_CLOUD_ORGANIZATION` | HCP organization name |
   | variable | `CLOUDFLARE_ACCOUNT_ID` | 32-character account ID (dashboard sidebar) |
   | secret | `ACCESS_ALLOWED_EMAILS` | JSON list, e.g. `["a@example.com","b@example.com"]` |

   The email allow-list is a secret, not a committed file or a plain variable, because this repo and its Actions logs are public: GitHub masks secrets in logs but prints variables. `allowed_emails` is also `sensitive`, so plans don't print the addresses.
5. **`terraform.tfvars`:** set `zone_name` and `hostname`. `plan` fails until they are real values.

## Getting the tunnel token

After the first apply, from a shell logged in to HCP (`terraform login`):

```
cd infra/cloudflare
export TF_CLOUD_ORGANIZATION=<org>
terraform init
terraform output -raw tunnel_token
```

`terraform output` only reads state, so it needs neither the Cloudflare token nor the variables. The dashboard also shows the token: *Zero Trust → Networks → Tunnels → lutron-control → Configure → install connector*.

The token lets anyone run a connector for this tunnel, so treat it like the LEAP certificates (`docs/process/secrets.md`): it lives only on plex, in a mode-600 file, never in the repo.

## Running cloudflared on plex

Run **one** of these, next to WifiHaven's cloudflared. Each tunnel has its own connector process; they don't share config, tokens or ports. Both pin this connector's metrics server to `127.0.0.1:20249`, so it can't collide with WifiHaven's. Unpinned, cloudflared picks the first free port in 20241–20245 ([Cloudflare: tunnel metrics](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/monitor-tunnels/metrics/)); in a container it binds `0.0.0.0`, which with host networking would publish metrics to the LAN. Pinning to localhost avoids both.

**Container (recommended; plex already runs everything in Docker):**

```
cd ~/lutron-control/infra/cloudflare/host
umask 077; printf 'TUNNEL_TOKEN=%s\n' '<token>' > .env
docker compose up -d
docker compose logs -f cloudflared     # expect "Registered tunnel connection" x4
```

It is its own compose project (`lutron-control-tunnel`, container `lutron-control-cloudflared`), with `restart: unless-stopped` and host networking so `http://localhost:8090` reaches the app's published port. `docker compose pull && docker compose up -d` in that directory updates it.

**systemd (if cloudflared is installed natively):** follow the comments at the top of `host/cloudflared-lutron-control.service`. Don't use `cloudflared service install`: it creates `cloudflared.service`, which is the name WifiHaven's connector most likely already has, and would replace it.

The origin is `http://localhost:8090` because `compose.yaml` publishes the app on `HTTP_PORT` (8090 on plex). This works with `HTTP_BIND=127.0.0.1` too, which keeps the status page off the LAN and reachable only through the tunnel.

## Checking it

- `https://<hostname>/` redirects to the Access login; an allow-listed email gets the status page, any other email is refused.
- *Zero Trust → Networks → Tunnels* shows `lutron-control` as **Healthy**, and WifiHaven's tunnel unchanged.
