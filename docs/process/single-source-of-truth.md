# Single source of truth

The same logical quantity or decision is computed in exactly **one** place; every other consumer calls it.

**The named sources in this repo:**

| fact | source |
|---|---|
| Every threshold, window and interval | `server/src/config.ts` (env-driven, one commented field each) |
| Whether the outlet should be on or off right now | the one rules module's `decide` function (pure, no I/O) |
| Wind values in mph | the weather module's normaliser; nothing downstream converts units |
| HTTP API shapes | the zod schemas the routes validate with |

**When two places seem to need the same logic:**

1. **COLLAPSE** it into one function that both places call.
2. If you can't, **TYPE-ENFORCE** it, so the compiler rejects drift.
3. Otherwise **ACCEPT + TEST-PIN**: a test that fails if the copies diverge.

A comment such as "keep in sync with X" is a smell. Reviewers flag it (checklist §1).
