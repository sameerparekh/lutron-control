# No dark-by-default: required config fails loud

A feature that needs config fails **loudly** when the config is missing or invalid. It never degrades silently to "off".

- **Boot validation:** `server/src/config.ts` validates the whole environment and throws a `ConfigError` that lists **every** problem at once. `main.ts` prints it and exits non-zero.
- **Absent is not "disabled":** a missing value is a bug, not a disable switch. Anti-patterns to grep for:
  - `process.env.X ?? <something that turns the feature off>`
  - an optional config value whose presence decides whether a feature runs
- **Genuinely optional behaviour** gets an explicit named flag, logged at startup and shown by `GET /api/status`. Example: `DRY_RUN=true|false`.
- **App-specific cases:**
  - A configured outlet zone name that the bridge does not have is a **boot failure**, never a server that runs and controls nothing.
  - Missing or unreadable LEAP certificates are a boot failure.
  - Weather data that can't be fetched is logged, shown on the status page, and after `WEATHER_STALE_FAILSAFE_MINUTES` turns the outlet off. It never silently leaves the last decision in place forever.
