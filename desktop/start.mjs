// Choose the process mode before the ordinary app loads its profile or opens a socket.
if (process.argv.includes('--tor-only')) await import('./tor/main.mjs')
else await import('./main.mjs')
