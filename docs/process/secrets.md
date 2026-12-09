# Secrets and the LEAP certificates

- Pairing with the Caséta bridge produces a client certificate, its private key and the bridge CA. Anyone with them can control every Lutron device in the house.
- They live on the server host only, in the directory named by `LUTRON_CERT_DIR`, mounted read-only into the container. They are **never** committed; `.gitignore` blocks `*.crt`, `*.key` and `*.pem` outside test fixtures.
- Test fixtures use throwaway self-signed certificates generated for the fake bridge, never real ones.
- `.env` files are never committed. `.env.example` documents every variable.
