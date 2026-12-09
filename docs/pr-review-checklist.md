# PR review checklist (independent, read-only, adversarial)

Every PR gets this review from a **separate agent**, not the author, before merge. Dispatch it with `/pr-review` (`.claude/commands/pr-review.md`); never run it in the authoring context.

## Output format

- Review **only** the changed lines (`git diff origin/main...HEAD`, three dots) and cite `file:line` for every finding. **Do not modify files.**
- Classify every finding **BLOCKER** (must fix before merge), **SHOULD-FIX** (fix now unless there is a stated reason not to) or **NIT**.
- Post it as a plain PR comment whose first line is `<!-- lutron-pr-review reviewed-sha=<40-char head sha> -->` and whose verdict line, at column 0, is `VERDICT: APPROVE @ <sha>` or `VERDICT: REQUEST-CHANGES @ <sha>`, for the same sha. Never approve with an open BLOCKER.
- **On every later push, re-run:** status each prior finding ADDRESSED / NOT-ADDRESSED / PARTIAL, review only `git diff <reviewed-sha>...HEAD` for new issues, and post a new marked comment.
- **Merge** once `CI` is green and the latest verdict is APPROVE for the current head. Merges are squash merges.

## 1. Single source of truth (highest priority)

- **Re-derivation is a BLOCKER.** New code that recomputes a threshold check, a unit conversion or the on/off decision outside its home (`docs/process/single-source-of-truth.md`).
- **Keep-in-sync comments** and hand-copied constants are a smell: recommend COLLAPSE or TYPE-ENFORCE.

## 2. Test integrity

- **Behaviour needs a test that fails without it.** Missing is a BLOCKER. For spawned work, the red commit comes before the green one.
- **Weakened tests are a BLOCKER:** assertions removed or loosened, `.skip` / `.only`, widened tolerances.
- **Mocked internals** where `TestClock`, the fake bridge or recorded fixtures would do: SHOULD-FIX.
- **Wall-clock timing or `sleep`** in a test: BLOCKER.

## 3. Safety of the controlled outlet

- **Every path that can leave the outlet on in high wind is a BLOCKER** unless the PR states why it is safe: stale weather data, a failed fetch, a bridge disconnect, a manual override without an expiry, a crash loop.
- **Commands to the bridge are idempotent** and only sent from the scheduler or an explicit API call, never from a read path.
- **`DRY_RUN` is honoured** everywhere a command could be sent.
- **Hysteresis and minimum hold** cannot be bypassed in a way that makes the outlet flap.

## 4. Config

- Missing or invalid config fails loudly at boot (`docs/process/no-dark-by-default.md`). A silent fallback that disables a feature is a BLOCKER.
- A new knob lives in `server/src/config.ts` with a comment and is documented in `.env.example`.

## 5. Secrets and exposure

- The server binds all LAN interfaces by default and has no auth yet. An endpoint that can switch the outlet needs auth or a loopback-only bind decided in the same PR: SHOULD-FIX at least.

- No certificates, keys, `.env` files or bridge addresses committed (`docs/process/secrets.md`). BLOCKER.

## 6. Scope and hygiene

- Unrelated changes: SHOULD-FIX, split them out.
- TODOs link issues (`TODO(#n)`).
- Dead code, commented-out code, debug logging: NIT, or SHOULD-FIX if there's a lot.

## 7. External APIs

- NWS requests carry the configured `User-Agent`; retries back off; polling stays at or above the configured interval.
- Units are read from the response, not assumed.

## 8. Unsourced facts and magic constants

- Claims about constants or behaviour cite their source (`docs/process/verify-and-cite.md`).
- An unnamed number in logic belongs in `server/src/config.ts` with a comment.
