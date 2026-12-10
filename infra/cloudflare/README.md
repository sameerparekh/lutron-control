# Cloudflare: public, login-protected access to the status page

Terraform here gives lutron-control its own Cloudflare Tunnel, a public hostname routed through it to the app on plex, and a Cloudflare Access application that only lets allow-listed emails in.

| file | what |
|---|---|
| `versions.tf` | Terraform and provider versions, the R2 state backend. |
| `main.tf` | Tunnel `lutron-control`, its ingress (hostname → `origin_service`, everything else 404), the proxied CNAME, the Google identity provider, the Access policy and application. |
| `variables.tf`, `terraform.tfvars` | Inputs. Zone, hostname and origin are committed; the account ID comes from a repo variable; the email allow-list and Google OAuth client from repo secrets. |
| `outputs.tf` | `tunnel_token` (sensitive), `tunnel_id`, `url`, `access_aud`, `google_oauth_redirect_uri`. |
| `host/` | How plex runs cloudflared for this tunnel: `compose.yaml` (container) or `cloudflared-lutron-control.service` (systemd). |

The WifiHaven tunnel on the same host is not in this config. Terraform only manages the resources it creates, so `plan` and `apply` never read or change WifiHaven's tunnel, DNS records or Access apps. One thing is account-wide: Cloudflare identity providers belong to the account, not to an app. An Access app (WifiHaven's included) that doesn't restrict its allowed logins will also offer the "Google (lutron-control)" button after the first apply. That doesn't let anyone new in, because each app's own policy still decides, but check WifiHaven's login page once after the first apply. To hide the button there, set that app's allowed identity providers.

## How it runs

- **State:** a private Cloudflare R2 bucket, `lutron-terraform-state`, key `infra/cloudflare/terraform.tfstate`, through Terraform's `s3` backend ([Cloudflare: remote R2 backend](https://developers.cloudflare.com/terraform/advanced-topics/remote-backend/)). Locking is `use_lockfile` (Terraform 1.10+): a `.tflock` object written with a conditional PUT, which R2 supports ([R2 conditional operations](https://developers.cloudflare.com/r2/api/s3/conditional-operations/)). The endpoint and R2 credentials come from `AWS_ENDPOINT_URL_S3`, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, so nothing account-specific is committed. This follows the R2 research in WifiHaven issue 3037.
- **R2 caveats** (from the same research): don't turn on R2 bucket locks for the state bucket, because a blocked write then returns 409 instead of the 412 Terraform reads as "locked". R2 has no object versioning, so there is no built-in rollback of state. Every resource here can be re-imported if the state is lost. A run that is killed mid-apply leaves `infra/cloudflare/terraform.tfstate.tflock` behind. Delete it in the R2 dashboard only after checking that no workflow run is active.
- **CI:** `.github/workflows/cloudflare.yml`, triggered by changes under `infra/cloudflare/`. Every PR gets `fmt`/`validate`; same-repo PRs also get `plan`, printed in the job summary. A merge to `main` runs `apply`. Each branch has its own concurrency group (never cancelled mid-run), and the state lock in R2 keeps runs on different branches from overlapping.
- If a secret or variable is missing, the job fails and lists every missing one.

## One-time setup

1. **R2 state bucket:** in the dashboard, *R2 → Create bucket* `lutron-terraform-state`. Keep it private, with no public access, no bucket lock rules and no lifecycle rules. Then *R2 → Manage API tokens → Create API token* with **Object Read & Write**, limited to that bucket only. Keep its *Access Key ID* and *Secret Access Key*. The state holds secrets (tunnel secret and token, Google client secret), so nothing else should be able to read this bucket.
2. **Cloudflare Zero Trust:** the account needs a Zero Trust organization, which it already has if WifiHaven uses Access. Its team name is under *Zero Trust → Settings → Team name and domain*.
3. **Google OAuth client** (created outside this repo): a *Web application* client with
   - Authorized JavaScript origin `https://<team>.cloudflareaccess.com`
   - Authorized redirect URI `https://<team>.cloudflareaccess.com/cdn-cgi/access/callback` (after apply, `terraform output google_oauth_redirect_uri` prints it)

   ([Cloudflare: Google as an identity provider](https://developers.cloudflare.com/cloudflare-one/identity/idp-integration/google)). The consent screen must let in every allow-listed address: user type *External* for Gmail accounts, and publishing status *In production*. In *Testing*, only listed test users can sign in and their sign-ins expire after 7 days. Google is the only login lutron-control offers (one-time PIN is not), so every allow-listed address needs a Google account. Access offers only this Google login for lutron-control and skips its login chooser; the email allow-list still decides who gets in.
4. **Cloudflare API token:** *My Profile → API Tokens → Create Token → Custom token*, with:

   | scope | permission | access |
   |---|---|---|
   | Account | Cloudflare Tunnel | Edit |
   | Account | Access: Apps and Policies | Edit |
   | Account | Access: Organizations, Identity Providers, and Groups | Edit |
   | Zone | DNS | Edit |
   | Zone | Zone | Read |

   *Account Resources:* include only your account. *Zone Resources:* include only the zone in `terraform.tfvars`. Leave *Client IP Address Filtering* empty (GitHub-hosted runners have no fixed IPs); set a TTL if you want the token to expire.
5. **GitHub repo** (*Settings → Secrets and variables → Actions*):

   | kind | name | value |
   |---|---|---|
   | secret | `CLOUDFLARE_API_TOKEN` | the token from step 4 |
   | secret | `R2_STATE_ACCESS_KEY_ID` | Access Key ID of the R2 token from step 1 |
   | secret | `R2_STATE_SECRET_ACCESS_KEY` | Secret Access Key of the R2 token from step 1 |
   | variable | `CLOUDFLARE_ACCOUNT_ID` | 32-character account ID (dashboard sidebar) |
   | secret | `ACCESS_ALLOWED_EMAILS` | JSON list, e.g. `["a@example.com","b@example.com"]` |
   | secret | `GOOGLE_OAUTH_CLIENT_ID` | from step 3, ends in `.apps.googleusercontent.com` |
   | secret | `GOOGLE_OAUTH_CLIENT_SECRET` | from step 3 |

   The email allow-list is a secret, not a committed file or a plain variable, because this repo and its Actions logs are public: GitHub masks secrets in logs but prints variables. `allowed_emails` is also `sensitive`, so plans don't print the addresses. The cost: a plan shows that the list changed, not which emails. Keep `sensitive` anyway.

`origin_service` in `terraform.tfvars` must match `HTTP_PORT` in plex's `.env` (8090). If that port changes, change both.

## Getting the tunnel token

After the first apply, with the R2 token from step 1:

```
cd infra/cloudflare
export AWS_ENDPOINT_URL_S3=https://<account_id>.r2.cloudflarestorage.com
export AWS_ACCESS_KEY_ID=<R2 access key id> AWS_SECRET_ACCESS_KEY=<R2 secret>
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
