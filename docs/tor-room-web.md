# Use KithMoot in Tor Browser

[Open the KithMoot onion address in Tor Browser](http://irpdgj6wwmbdvk2useu57pf6iyepvl3pl7pbrhvqjq6733zdzpmc5fid.onion/).
The client opens encrypted text rooms with a temporary identity. Paste a Tor
room invitation from Android or Desktop, or start a room using your onion Nostr
relay address and share its invitation.

## Host your own copy

Build with `npm ci` and `npm run build:tor-web`. Serve the four files in
`app/tor-room/dist/` from a dedicated v3 onion service. A loopback-only static
Caddy site can serve the files.

```caddy
:8084 {
	bind 127.0.0.1
	root * /srv/kithmoot-tor
	encode zstd gzip
	header {
		Content-Security-Policy "default-src 'none'; script-src 'self'; style-src 'self'; connect-src ws://*.onion:* wss://*.onion:*; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
		Referrer-Policy no-referrer
		X-Content-Type-Options nosniff
		Cache-Control no-store
	}
	file_server
}
```

Copy the build output into `/srv/kithmoot-tor` and map the onion service to
that loopback listener in `torrc`.

```text
HiddenServiceDir /var/lib/tor/kithmoot-web/
HiddenServicePort 80 127.0.0.1:8084
```

Read the `hostname` file in the Tor service directory for the address. Use
Tor Browser to open that address. The normal website and its service worker
have their own origin. This instance serves static files and uses the room's
configured onion relays for messages. The relays' own retention policies apply.

See the [Tor Project onion service guide](https://community.torproject.org/onion-services/setup/)
for the service directory and permission setup.
