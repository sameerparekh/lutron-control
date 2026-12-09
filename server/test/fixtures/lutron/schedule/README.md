# Recorded Caséta schedule responses

Read-only LEAP reads of the owner's Smart Bridge (L-BDG2-WH, firmware 08.28.13f000, LEAP
01.124), made from plex on 2026-12-09 with pylutron-caseta's `leap` CLI. One file per URL, `/`
replaced by `_`.

Trimmed to the two events that switch the outlet's zone (`/zone/8`, "Garage / Outdoor"):
"Inflaties Wake Up" (sunrise −1 h, on) and "Inflaties Sleep" (22:00, off). The real
`/timeclock/1` lists nine more events (11, 13, 18, 24–29) for other zones; they are left out of
`timeclock.json` and `timeclock_1_timeclockevent.json` because their programming models were not
recorded. Every other field is as the bridge returned it.

`FakeBridge` serves these, rewriting `/zone/8` to the zone under test.
