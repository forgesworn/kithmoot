# The packaged Linux app in a local call trial

`test/forwarded-room-call.spec.ts` can use the packaged app in place of the
unpackaged one. A packaged app takes no test profile, claims the `kithmoot:`
links and looks for updates, so it runs in a container of its own: it reaches
only the trial's ports on the computer outside, and leaves nothing behind.

```sh
docker build -t kithmoot-call desktop/test/linux-call
E2E_FORWARDED_PACKAGE="$PWD/desktop/out/KithMoot-linux-arm64" npx playwright test \
  --config playwright.forwarded-calls.config.ts -g "the desktop app takes part"
```

Use the package that matches the machine. Build its web files with the same
`VITE_` settings as the trial's.

`E2E_FORWARDED_ONLY=tcp` or `tls` leaves the app only that way to the relay. `E2E_FORWARDED_NETEM` makes
what the app sends worse, in the words of `tc netem` with commas for spaces:
`delay,80ms,20ms,loss,2%`. `E2E_FORWARDED_LOSS_IN=0.08` loses that part of what
comes to it. `E2E_FORWARDED_RATE_IN=900kbit` is how much gets through while the
trial makes the app's connection too small.
