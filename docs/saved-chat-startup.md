# Measuring saved chat startup

Use a local Chromium profile with one real room created by the fixture, one
message, the local relay and the service worker blocked. Start each sample
in a new tab of that profile. No external relay is needed. Use the same
machine, browser, account size, cache settings and background workload on
both builds when comparing changes.

```sh
PERF_RESTORE_RUNS=30 E2E_PORT=4474 npx playwright test test/rooms.spec.ts \
  --project=chromium --workers=1 --retries=0 -g 'profile a saved chat'
```

Each measurement starts at navigation. The list milestone is the first
visible open button for the right room. The test opens it and waits for the
saved message and two animation frames before filling the composer and
checking the draft. Nothing is sent during measured launches. Timings
include browser automation. The output directory contains `warm-profile.json`
with durations, navigation and resource transfer sizes, long tasks, browser
version and source revision. Chromium also reports cumulative renderer
task duration and JavaScript heap use at the end of the sample. Peak
process memory and whole-device CPU require separate measurement. The
receipt excludes chat contents, links and keys.

## First observation on 11 December 2026

With the app at `5595e31b` and the probe under development, 30 runs on a busy
Mac gave the following cumulative times in milliseconds.

| Milestone | Median | 95th percentile |
| --- | ---: | ---: |
| Saved chat visible in list | 868 | 1,670 |
| Message visible after opening | 1,143 | 2,351 |
| First draft accepted | 1,484 | 2,536 |

Reported median resource transfer through the draft was 1,207,638 bytes.
The original run retained the aggregate log. A three-run smoke test at
`e1f25512` verified the per-run JSON output on Chromium 151.0.7922.34.
This establishes the measurement path. A controlled comparison, cold
process startup, larger restored accounts, offline startup, installed phone
builds, CPU and peak memory remain outstanding.
