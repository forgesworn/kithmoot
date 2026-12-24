/**
 * Immediate call-media teardown ordering on leave.
 *
 * Local capture devices and outbound RTP senders must stop and detach
 * synchronously before awaiting recording finalisation or relay sign-off, so a
 * slow or stalled muxer can never leave microphone or camera active after the
 * user leaves a call.
 */
export interface LeaveCallTeardownOptions {
  stopLocalMedia: () => void
  detachOutboundTracks: () => void
  stopRecording?: () => Promise<void>
  signOffCall: () => Promise<void>
  onRecordingError?: (error: unknown) => void
}

export async function leaveCallWithRecordingTeardown(opts: LeaveCallTeardownOptions): Promise<void> {
  opts.stopLocalMedia()
  opts.detachOutboundTracks()
  const recordingStop = opts.stopRecording
    ? opts.stopRecording().catch(error => { opts.onRecordingError?.(error) })
    : undefined
  await opts.signOffCall()
  if (recordingStop) await recordingStop
}
