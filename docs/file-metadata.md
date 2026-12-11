# File metadata and connection visibility

The Metadata destination describes local observations and potential disclosures;
it is not a packet capture or an assertion about a service's retention policy.
It shows configured relay health, the file-storage choice, account identity,
selected ICE route and byte counts. Only the viewer's own server-reflexive ICE
addresses are listed. Remote addresses, room links, SDP and credentials are
excluded. Connection data is neither uploaded nor persisted by this view.

Public-IP geography is approximate. The optional lookup explicitly contacts
ipwho.is, without cookies or a referrer, only after a click that explains the
additional disclosure. No geolocation permission or automatic lookup is used.
An address obtained through ICE need not be the address a web request uses.

## Before file sharing

The web/desktop app runs cleaning before file encryption, storage authorisation
or upload, for picker, clipboard and drop attachments, including group storage
and paired Bothy. The Bothy controller checks its owner and route again after
cleaning. The original stays local. An error never falls back to uploading it.
The library/protocol can still receive files sent by older or independent
clients; recipient safety checks remain necessary.

Supported paths (64 MiB input/output bound):

- Still JPEG/PNG and browser-decodable still formats: decode oriented pixels
  and encode a fresh JPEG/PNG. Unsupported decoders hold the file unsent.
- GIF/APNG/WebP animation: retain picture, frame and timing blocks, discard
  EXIF/XMP, comments, timestamps and unknown ancillary blocks.
- MP4/MOV, WebM/Matroska, MP3, WAV, FLAC and Ogg: rebuild from audio/video
  packets with no source tags, names, languages, chapters, covers, attachments
  or data tracks. Keep rotation/flip required for playback. Unsupported
  codec/container combinations stay unsent.
- PDF: rebuild current pages without document info, XMP, annotation authors
  or dates, old incremental revisions, embedded document attachments or
  orphaned objects. Strip metadata segments from embedded JPEG pictures.
  Unsupported image encodings, scripts and attached-file annotations are held.
- DOCX/XLSX/PPTX and ODT/ODS/ODP: rebuild the ZIP without original timestamps,
  extra fields or archive comments. Remove document properties, comments,
  revision authors/IDs, deleted text and custom XML; accept inserted text and
  clean embedded pictures. Macro/embedded-file/signed containers are held.
- Plain text/Markdown/CSV/TSV/JSON/YAML/logs/subtitles: retain visible bytes;
  these have no separate metadata container. Other archives and formats stay
  unsent with export guidance.

Cleaning is not anonymisation or content redaction. Filenames, faces, speech,
visible text, identifiers inside ordinary content and information encoded in
picture/sound content remain. Compressed media bitstreams are preserved, so
codec-level auxiliary data is outside the current container-tag cleaning.
Do not describe the cleaner as removing every possible hidden identifier.
Recipients can keep/forward content. Existing links are not new local uploads.

Dependencies and exact source/licence notices ship at
`/j/metadata-third-party-notices.txt`; libraries are unmodified. This introduces
no publisher conversion service, file-inspection endpoint or telemetry.

## Update notes

Check the changes between the previous shipped revision and the revision
being packaged. Include only features available in that platform’s shipped
configuration. Check the actual package commit when a release branch and
main have diverged.

- For web changes, update the date, title, changes and stable `id` in
  `app/src/release-notes.json`. Keep the ID when there are no new highlights.
  The waiting service worker answers preview requests from its own copy,
  even if a newer build has been published. Reading it leaves the update waiting.
- With each desktop version bump, add one matching entry to
  `app/src/desktop-release-notes.json`. Keep previous entries for clients
  with a pending update. The desktop build requires an exact match.
  Publish the catalogue on the web alongside the update feed. The web
  `whats-new.json` keeps web notes at the top level for older browsers and
  desktop records under `desktop`. A missing version shows as unavailable.
- Android uses the release notes in its own signed update manifest.

Settings reads the installed summary offline. Returning users get a dismissible
notice when the ID changes. First visits do not. Check both builds with
`npx playwright test test/metadata.spec.ts test/updates.spec.ts --project=chromium --project=chromium-desktop -g 'changes again|reading offered|desktop preview'`.
