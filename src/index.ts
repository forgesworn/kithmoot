export { KINDS } from './kinds.js'
export { connectNearbyBle, type ConnectNearbyBleOptions, type NearbyBleLink, type NearbyBluetooth } from './nearby-ble.js'
export { nearbyRoomDiscovery, type NearbyFrame } from './nearby-ble-wire.js'
export { connectNearbyRoom, NearbyPublicationUnconfirmed, type ConnectNearbyRoomOptions } from './nearby-room.js'
// Keep the web pilot's recap transport internal until its protocol settles.
export {
  KithmootNodeError, parseKithmootNodePairingLink, claimKithmootNode, enrolNodeRoom,
  requestNodeVeilChallenge, resumeNodeVeilAdmission, submitNodeVeilAdmission,
  manageNodeRoomPoll, readNodeRoomPoll, castNodeRoomPollBallot,
  queryKithmootNodeStatus, openHostedKithmootNode, queryNodeHostGrant, postNodeGrant, queryNodeAccess, nodeTurnCredentials, nodeForwarderCredentials, closeNodeRoom,
  queryNodeCloseOperation, assertNodeRoomTransport, nodeQuietRoomTransport, assertNodeCallFactory,
  nodeRoomTransport, nodeKeeperInbox, nodeCallFactory,
} from './kithmoot-node.js'
export type {
  NodeClientOptions, NodeRoomEnrolmentOptions, NodeRelayOptions, PairedKithmootNode,
  NodeOwnerStatus, NodeCallCapacity, NodeCallDiagnostics, NodeClosePhase, NodeCloseInstruction, NodeCloseStatus,
  NodePairingLink, NodeDeviceAccess, NodeHostGrant,
} from './kithmoot-node.js'
export { openNodeDeviceAccess, type NodeDeviceAccessController, type NodeDeviceSnapshot, type NodeDeviceStore } from './node-device-access.js'
export * from './node-admission.js'
export * from './node-room-close.js'
export { assertV3OnionHostname, normaliseTorRelayUrl, assertTorRoomTransport, requireFreshAnonymousPersona } from './anonymous.js'
export type { NetworkProfile } from './anonymous.js'
export { verifyEventUncached } from './verify.js'
export { HISTORY_IMPORT_MAX_EVENTS, HISTORY_IMPORT_MAX_EVENT_BYTES, historyImportRequest, assertHistoryImportRequest, importBoundedHistory, oldestHistoryCursor, type BoundedHistoryImport, type HistoryCursor, type HistoryImportReceipt, type HistoryImportRequest, type HistoryImportResult, type HistoryReadResult, type HistoryRelayReader, type HistoryRequestClass, type HistoryTerminal } from './history-import.js'
export { generateRoomSecret, deriveRoom, encodeJoinUrl, decodeJoinUrl, parseRoomPolicy } from './room.js'
export { parseRoomLink, encodeRoomLink, safeIceUrls } from './link.js'
export { CONTACT_INVITATION_TAG, MAX_CONTACT_INVITATION_BYTES, contactInvitationRumor, readContactInvitation,
  wrapContactInvitation, unwrapContactInvitation, isContactInvitationWrap } from './contact-invitation.js'
export type { ContactInvitation, ContactInvitationIdentity, ContactInvitationRumor } from './contact-invitation.js'
export type { RoomLink } from './link.js'
export { DEFAULT_ICE_URLS, LEGACY_DEFAULT_ICE_URLS, isDefaultIceUrls, isLoopbackHostname, originStunGuess, stunFromTurnUrl } from './ice-defaults.js'
export { RoomAgent, AGENT_CHANNEL, TRANSCRIPT_CHANNEL, MINUTES_CHANNEL, DEFAULT_RELAYS } from './agent.js'
export { CONTROL_CHANNEL, encodeControl, decodeControl, DEFAULT_APPROVAL_OPTIONS, MAX_APPROVAL_TEXT, MAX_APPROVAL_OPTIONS } from './control.js'
export type { ControlMessage, CatalogueEntry, RunningAgent, ModelShortcut, KnockDetails } from './control.js'
export {
  GROUP_GRANT_KIND, GRANT_SCOPES, KEEPER_SCOPES, MAX_GRANT_SECONDS, GRANT_LIFETIME_SECONDS, GRANT_RENEW_WITHIN_SECONDS,
  GrantReceiver, buildGrant, buildRevocation, buildReset, newGrantId, nextCreatedAt, parseGroupEvent, groupNodeFromBase, isHostName, canonicalBytes,
} from './group-grants.js'
export type { GrantReceiverSnapshot } from './group-grants.js'
export type { GroupEvent, GrantScope, GrantStatus, ParsedGrant, ParsedReset, ParsedGroupEvent, GroupEventVerdict, GroupEventRefusal, GroupEventContext, GroupNode, GrantSpec } from './group-grants.js'
export type { GroupGrantsConfig, GroupGrantStore } from './group-grants-keeper.js'
export type { JoinRoomOptions, JoinLiveRoomOptions, CreateRoomOptions, KeeperState, ApprovalRequestOptions, ApprovalOutcome, IgnoredApproval, KnockNotice, AskFirstNotice } from './agent.js'
export { signAskFirstState, verifyAskFirstState, signRoomLink, verifyRoomLink, type AskFirstState } from './ask-first.js'
export { parseKeeperState, serialiseKeeperState, KEEPER_STATE_VERSION } from './keeper-state.js'
export type { StoredKeeperState } from './keeper-state.js'
export {
  deriveEpoch,
  generateEpochSecret,
  encodeRekeyEvent,
  encodeRekeyEvents,
  decodeRekeyEvent,
  decodeRekeyShardEvent,
  peekRekeyEvent,
  readRekeyCommit,
  HISTORY_WINDOW_SECONDS,
  MAX_HISTORY_EPOCHS,
  epochsInWindow,
  encodeEpochRequest,
  decodeEpochRequest,
  epochRequestAdmission,
  deriveEpochRequestKey,
  EPOCH_REQUEST_KEY_INFO,
  encodeEpochGrant,
  decodeEpochGrant,
  hostRoomEpoch,
  requestRoomEpoch,
  EpochRefusedError,
  signAdmins,
  verifyAdmins,
  canonicalAdmins,
  signChannels,
  verifyChannels,
  canonicalChannels,
  CHANNEL_NAME,
  RESERVED_CHANNELS,
  MAX_EPOCH,
} from './epoch.js'
export { EPOCH_COMMIT_PREFIX, epochCommitment } from './epoch-commit.js'
export {
  MEMBER_EPOCH_KINDS,
  MAX_MEMBER_EPOCH_CHAIN,
  MEMBER_EPOCH_REQUEST_KEY_INFO,
  deriveMemberEpochRequestKey,
  readRekeyEvidence,
  encodeMemberEpochRequest,
  decodeMemberEpochRequest,
  encodeMemberEpochGrant,
  decodeMemberEpochGrant,
  hostMemberEpochDesk,
  memberEpochSource,
  requestMemberEpoch,
} from './member-epoch.js'
export type {
  RekeyEvidence,
  MemberEpochRequest,
  MemberEpochGrant,
  HostMemberEpochDeskOptions,
  MemberEpochRequestOptions,
  MemberEpochSource,
} from './member-epoch.js'
export { signMeetingPolicy, verifyMeetingPolicy, signRecordingNotice, verifyRecordingNotice, canonicalSpeakers, meetingAllows, withSpeaker, withMeetingMode, recordingView, MAX_MEETING_SPEAKERS, RECORDING_REPOST_SECONDS, RECORDING_STALE_SECONDS, RECORDING_FORGET_SECONDS, HAND_TTL_SECONDS, type MeetingPolicy, type RecordingNotice, type RecordingView, type MeetingMedia } from './meeting.js'
export { signAudioMeeting, verifyAudioMeeting } from './meeting.js'
export { signRecordingCaptureNotice, verifyRecordingCaptureNotice, isRecordingCapture, type RecordingCapture, type RecordingCaptureNotice } from './meeting.js'
export {
  STATS_CHANNEL, STATS_CHANNEL_SECONDS, STATS_ON_SECONDS, STATS_RENEW_SECONDS, STATS_ASK_WAIT_MS, STATS_ANSWER_SPACING_MS, STATS_ANSWERS_PER_MINUTE, SHARED_WORDS,
  signStatsNotice, verifyStatsNotice, nextStatsNotice, statsSharingOn, newerStatsNotice, validSharedFacts, newAskId,
  encodeStatsAsk, encodeStatsReport, decodeStatsMessage,
  type StatsNotice, type StatsScope, type SharedFacts, type SharedRelay, type SharedPeer, type SharedConnection, type StatsMessage, type SharedWordSet,
} from './stats-sharing.js'
export { readLiveRecordingState, verifyLiveRecordingState, recordingProfile, type LiveRecordingState } from './live-recording.js'
export { signRoomMessageTimer, verifyRoomMessageTimer, RoomMessageTimers, MESSAGE_TIMER_SECONDS, type RoomMessageTimer, type MessageTimerSeconds } from './room-message-timer.js'
export { signRoomStorage, verifyRoomStorage, MAX_ROOM_STORAGE_NODES, type SignRoomStorageOptions, type VerifyRoomStorageOptions } from './room-storage.js'
export {
  GroupStorage, GroupStorageError, buildGroupToken, deleteGroupBlob, GROUP_STORAGE_WAITING, GROUP_STORAGE_MESSAGES,
  GROUP_GET_TOKEN_SECONDS, GROUP_UPLOAD_TOKEN_SECONDS, GROUP_DELETE_TOKEN_SECONDS, GROUP_TOKEN_REUSE_MARGIN_SECONDS, GROUP_REQUEST_TIMEOUT_MS,
  type GroupStorageOptions, type GroupUploadResult, type GroupStorageReason, type HeadOutcome, type GroupBlobDeleteOutcome, type DeleteGroupBlobOptions,
} from './group-storage.js'
export { signRoomRelays, verifyRoomRelays, canonicalRoomRelays, invitationRelaysFrom, withRoomRelays, MAX_ROOM_RELAYS, type SignRoomRelaysOptions, type VerifyRoomRelaysOptions } from './room-relays.js'
export { renameRoomOp, carryRoomNameOp, roomNameFromMessage, compareRoomNames, followRoomName, RoomNameBook, ROOM_NAME_REPOST_SECONDS, ROOM_NAME_REKEY_GRACE_SECONDS, type RoomNameOp, type RoomNameRecord, type RoomNameEpochs, type RoomNameSession, type FollowRoomNameOptions, type RoomNameFollower } from './room-name.js'
export { createLogoImage, readLogoImage, logoDataUrl, logoFromCanvasEncoding, MAX_LOGO_BYTES, MAX_LOGO_PIXELS, type LogoImage } from './logo-image.js'
export { roomLogoOp, roomLogoFromMessage, compareRoomLogos, followRoomLogo, RoomLogoBook, type RoomLogoRecord, type RoomLogoSession, type RoomLogoFollower } from './room-logo.js'
export { type RoomLogoOp } from './room-logo-payload.js'
export type {
  RoomEpoch,
  EpochKeys,
  RekeyNotice,
  RekeyShardBody,
  RekeyShardNotice,
  LeftEpoch,
  EpochRefusal,
  EpochRequest,
  EpochGrant,
  EncodeRekeyOptions,
  DecodeRekeyOptions,
  DecodeRekeyShardOptions,
  PeekRekeyOptions,
  EncodeEpochRequestOptions,
  DecodeEpochRequestOptions,
  EpochRequestAdmissionOptions,
  EncodeEpochGrantOptions,
  DecodeEpochGrantOptions,
  HostRoomEpochOptions,
  RequestRoomEpochOptions,
  SignAdminsOptions,
  VerifyAdminsOptions,
} from './epoch.js'
export {
  createRoomInvitation,
  roomInvitation,
  invitationAuthority,
  deriveInvitationId,
  encodeInvitationRequest,
  encodeInvitationAccountProof,
  decodeInvitationRequest,
  encodeInvitationGrant,
  encodeInvitationDecline,
  decodeInvitationDecline,
  InvitationDeclinedError,
  decodeInvitationGrant,
  decodeRoomAdmissionGrant,
  verifyInvitationDelegation,
  encodeInvitationRetirement,
  decodeInvitationRetirement,
  decodeInvitationRetirementNotice,
  ROOM_ENDED_MESSAGE,
  hostRoomInvitation,
  requestRoomAdmission,
  requestRoomAdmissionCapability,
  INVITATION_DELEGATION_TTL_SECONDS,
  MAX_INVITATION_DELEGATION_DEPTH,
} from './invitation.js'
export type {
  RoomInvitation,
  RoomInvitationHost,
  InvitationDelegation,
  RoomInvitationDelegate,
  RoomAdmission,
  EncodeInvitationRequestOptions,
  EncodeInvitationAccountProofOptions,
  DecodeInvitationRequestOptions,
  EncodeInvitationGrantOptions,
  EncodeInvitationDeclineOptions,
  InvitationDecline,
  DecodeInvitationGrantOptions,
  EncodeInvitationRetirementOptions,
  HostRoomInvitationOptions,
  RequestRoomAdmissionOptions,
} from './invitation.js'
export {
  createDeviceCredential,
  verifyDeviceCredential,
  PERSON_CREDENTIAL_MAX_SECONDS,
  RestampedCredentialExpiryError,
} from './credential.js'
export {
  SEAL_TAG,
  PQ_SEAL_TAG,
  PQ_SEAL_COMMITMENT_INFO,
  HYBRID_SEAL_INFO,
  PQ_SEAL_PREFIX,
  SENDER_TAG,
  sealSender,
  isSealPubkey,
  isPqSealCommitment,
  generateSealKey,
  generatePqSealKey,
  pqSealFromSeed,
  pqSealCommitment,
  parsePqSealEk,
  credentialSeal,
  credentialPqSeal,
  verifiedPqSealEk,
  sealTarget,
  hybridConversationKey,
  hybridSealTo,
  openHybridSealed,
  sealTo,
  openSealed,
  newerCredential,
  SEAL_LABELS,
  ML_KEM_768_EK_BYTES,
  ML_KEM_768_DK_BYTES,
  ML_KEM_768_CT_BYTES,
  ML_KEM_768_SS_BYTES,
  ML_KEM_768_SEED_BYTES,
  initPqWasm,
  pqBackend,
  mlKem768CheckEk,
  mlKem768Keygen,
  mlKem768KeygenFromSeed,
  mlKem768Encaps,
  mlKem768Decaps,
  mlKem768DecapsFromSeed,
} from './seal.js'
export type { SealKey, PqSealKey, PqSealDecryptKey, SealToOptions } from './seal.js'
export { encodePersistentInvitation, decodePersistentInvitation, requestPersistentRoomAdmission, isInvitationRelays, requireInvitationRelays, MAX_INVITATION_RELAYS } from './persistent-invitation.js'
export type { PersistentRoomAdmission } from './persistent-invitation.js'
export { readRendezvousProvision, readRendezvousProvisionEnvelope, RENDEZVOUS_PURPOSE, RENDEZVOUS_PROVISION_MAX_SECONDS } from './rendezvous-provisioning.js'
export type { RendezvousProvision, RendezvousProvisionExpect, RendezvousProvisionResult, RendezvousProvisionEnvelope, RendezvousProvisionEnvelopeResult } from './rendezvous-provisioning.js'
export type { CreateCredentialOptions, VerifyResult } from './credential.js'
export { localIdentity } from './identity.js'
export { sanitiseDisplayName, MAX_DISPLAY_NAME_LENGTH } from './display-name.js'
export type { ParticipantIdentity, UnsignedEvent } from './identity.js'
export { encodeRosterEvent, decodeRosterEvent, newSid, presenceKey,
  ROSTER_ENVELOPE_2, MAX_ROSTER_EVENT_BYTES, rosterEnvelope2Digest } from './roster.js'
export type { EncodeRosterOptions, DecodeRosterOptions } from './roster.js'
export { resolveSingularRoles } from './roles.js'
export type { RoleAssignment } from './roles.js'
export { wrapSignal, unwrapSignal, unwrapSignalEvent, SIGNAL_EXPIRATION_SECONDS, SIGNAL_PROFILE, MAX_SIGNAL_WRAP_LENGTH } from './signal.js'
export type { AnnotationPoint, ScreenAnnotation, SignalBody, SignalType } from './signal.js'
export { RELAY_TEST_STAGES, RELAY_TEST_ANSWER_MS, RELAY_TEST_RUN_MS, RELAY_TEST_COOLDOWN_MS, RELAY_TEST_SIGNALS_PER_WINDOW, MAX_RELAY_TEST_ENDPOINT_LENGTH, validRelayTestRequest, validRelayTestResult, relayTestVerdict, relayTestFinding } from './relay-test.js'
export type { RelayTestStage, RelayTestRequest, RelayTestResult, RelayTestObservations, RelayTestVerdict } from './relay-test.js'
export type { RosterEntry, TrackAdvert, TrackRole, SingularRole, DeviceCredential, CallMembership, PqProtectionStatus } from './types.js'
export {
  RoomSession,
  PRESENCE_TTL_SECONDS,
  HEARTBEAT_INTERVAL_MS,
  CREDENTIAL_RENEWAL_FRACTION,
  DEFAULT_EPOCH_SETTLE_MS,
  DEFAULT_EPOCH_REQUEST_TIMEOUT_MS,
  EPOCH_RETRY_MS,
  EpochUnreachableError,
  CredentialRenewalError,
  CONFERENCE_ENDED_MESSAGE,
} from './session.js'
export { withExpiration, isRoomEnds, requireRoomEnds, MAX_ROOM_ENDS_SECONDS } from './expiration.js'
export type {
  ParticipantView,
  CallView,
  PublishOptions,
  RoomSessionOptions,
  RoomSessionBaseOptions,
  PrimaryRoomSessionOptions,
  SecondaryRoomSessionOptions,
  EpochGap,
  EpochConflict,
  EpochWaitReason,
} from './session.js'
export type { RoomProfile } from './room-profile.js'
export {
  createPairingCode,
  encodePairingRequest,
  decodePairingRequest,
  encodePairingGrant,
  decodePairingGrant,
  hostPairing,
  requestPairing,
} from './pairing.js'
export type {
  EncodePairingRequestOptions,
  DecodePairingRequestOptions,
  EncodePairingGrantOptions,
  DecodePairingGrantOptions,
  HostPairingOptions,
  RequestPairingOptions,
} from './pairing.js'
export { NostrRelayPool, normaliseRelayConfig, MAX_POOL_RELAYS } from './relay-pool.js'
export { markNothingKept, nothingKept } from './publish-outcome.js'
export { LANES, LANE_MEANING, LANE_LABEL, LANE_GLYPH, isLane, laneOfRelayUrl, laneOfRelays, weakestLane, isDowngrade } from './lane.js'
export { QUIET_SLOT_SECONDS, QUIET_KINDS, QUIET_BLOCKED_KINDS, QUIET_DEVICE_SLOTS, QUIET_HISTORY_SECONDS, QUIET_BUCKET_BYTES, QUIET_CANNOT_SEND, QUIET_TOO_LONG, QUIET_NO_FILE_ANNOUNCE, isQuietPolicy, quietCounterRange, quietRoomTransport } from './quiet.js'
export type { QuietRoomOptions, QuietRoomTransport, QuietUsedState } from './quiet.js'
export {
  CADENCE_VERSION,
  CADENCE_EPOCH_SECONDS,
  CADENCE_SLOT_SECONDS,
  CADENCE_BUCKET_BYTES,
  CADENCE_DEVICE_SLOTS,
  CADENCE_COUNTERS_PER_DEVICE,
  CADENCE_MAX_LEASE_EPOCHS,
  CADENCE_MAX_FUTURE_START_EPOCHS,
  CADENCE_INNER_KINDS,
  CADENCE_CONTENT_TYPE,
  CADENCE_AUTH_KIND,
  cadenceServer,
  cadenceLeasePath,
  cadenceQueuePath,
  cadenceLeaseStatusPath,
  cadenceStopPath,
  cadenceRekeyPath,
  cadenceWithdrawPath,
  deriveCadenceDropPublicKeys,
  buildCadenceLease,
  buildCadenceQueue,
  buildCadenceMutation,
  buildCadenceRekey,
  buildCadenceStatus,
  serialiseCadenceBody,
  cadencePayloadSha256,
  signCadenceRequest,
} from './box-cadence.js'
export type {
  CadenceDropPublicKey,
  CadenceLeaseRequest,
  CadenceQueueRequest,
  CadenceMutationRequest,
  CadenceStatusRequest,
  CadenceReceipt,
  CadenceSignedRequest,
  CadenceScope,
  BuildCadenceLeaseOptions,
} from './box-cadence.js'
export type { AgentQuietOptions } from './agent.js'
export type { Lane } from './lane.js'
export type { RelayTransport, RelayConfig, RelayHealth, NostrRelayPoolOptions } from './relay-pool.js'
export { evaluateAccess, evaluateAgentAccess, issueKindredProof } from './access.js'
export type { IssueKindredProofOptions } from './access.js'
export type { AccessTier, AgentRule, RoomPolicy, KindredProof, AgentOwnership } from './types.js'
export { issueAgentOwnership, verifyAgentOwnership, normaliseAgentOwnership } from './ownership.js'
export type { IssueAgentOwnershipOptions, VerifyAgentOwnershipOptions, OwnershipVerdict } from './ownership.js'
export { Peer } from './peer.js'
export type { RTCPeerConnectionLike, PeerFactory, PeerOptions, PeerContext, RouteTier } from './peer.js'
export { Mesh, DEFAULT_FORWARDER_TIMEOUT_MS, DEFAULT_ROUTE_TIMEOUT_MS, DEFAULT_DIRECT_CHECK_TIMEOUT_MS, DEFAULT_TURN_ROUTE_TIMEOUT_MS, DEFAULT_RENEGOTIATION_TIMEOUT_MS, EXHAUSTED_RETRY_MS, MAX_EXHAUSTED_RETRY_MS } from './mesh.js'
export type { MeshOptions, MeshSession, MeshDiagnostic, RemoteAnnotation, RemoteRelayTest, RemoteTrack, ForwarderMediaPipeline, ForwardingState, RouteView } from './mesh.js'
export type { LadderState, PairDiagnostics } from './pair-controller.js'
export {
  ReachabilityProbe,
  classifyReachability,
  isGloballyRoutable,
  parseIceCandidate,
} from './reachability.js'
export type { CandidateLike, CandidateType, ParsedCandidate, Reachability, ReachabilityReport } from './reachability.js'
export {
  ASSIST_STREAMS_PER_PAIR,
  MAX_ASSISTED_PAIRS,
  assistCostBps,
  assistDecision,
  assistPairKey,
  assistSlots,
  buildAssistOffer,
  rankAssistants,
  sanitiseAssistOffer,
  selectAssistant,
  spareUplinkBps,
} from './peer-assist.js'
export type {
  AssistBlock,
  AssistCandidate,
  AssistDecision,
  AssistEnvironment,
  AssistSelectionOptions,
  AssistVolunteer,
} from './peer-assist.js'
export type { AssistOffer } from './types.js'
export { DEFAULT_RELAY_QUEUE, FrameRelay, PeerRelay, RelayPair, detectRelayCapability } from './peer-relay.js'
export type {
  DetectRelayOptions,
  EncodedStreamPair,
  PeerRelayOptions,
  RelayCapability,
  RelayMechanism,
  RelayScope,
  RelayStats,
} from './peer-relay.js'
export { UplinkProbe, summariseStats, MIN_SAMPLE_MS, STALE_AFTER_MS } from './uplink.js'
export type { StatLike } from './uplink.js'
export {
  encodeChatEvent,
  decodeChatEvent,
  deriveChannel,
  ChatLog,
  MAX_CHANNEL_NAME_LENGTH,
  MAX_CHAT_TEXT_LENGTH,
  CHAT_RETENTION_SECONDS,
  MAX_CHAT_MESSAGES,
  MAX_CHAT_MESSAGES_PER_MINUTE,
  CHAT_ARCHIVE_PAGE,
  MAX_PAST_EPOCHS,
  MAX_CHAT_ATTACHMENTS,
  MAX_ATTACHMENT_URL_LENGTH,
  MAX_ATTACHMENT_NAME_LENGTH,
  normaliseAttachment,
  CONVERSATION_MOVED,
  CredentialExpiredError,
  chatStreamsOf,
} from './chat.js'
export { archiveTag, compareArchived, olderThan, reseedCandidates, MAX_RESEED_EVENTS } from './archive.js'
export type { EventArchive, ArchiveQuery, ArchiveCursor, ArchiveMeta } from './archive.js'
export type {
  ChatMessage,
  ChatMessageKind,
  ChatAttachment,
  EpochRoot,
  PastEpoch,
  ChatLogOptions,
  EncodeChatOptions,
  DecodeChatOptions,
  SendOptions,
  PreparedSend,
  ChatStream,
} from './chat.js'
export {
  decryptEnvelope,
  decryptEnvelopeBlob,
  fetchAttachment,
  fetchAttachmentBlob,
  verifyEnvelopeHash,
  sha256Hex,
  sha256BlobHex,
  parseRecoveryKey,
  formatRecoveryKey,
  deriveEnvelopeKey,
  canonicalEnvelopeName,
  paddedPlaintextLength,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  DEFAULT_MAX_BLOB_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_ENVELOPE_BYTES,
  encryptEnvelope,
  encryptEnvelopeBlob,
  uploadEnvelope,
  uploadEnvelopeBlob,
  buildFileEvent,
  buildUploadAuthorisation,
  encodeBlossomAuthorisation,
  normaliseBlossomServer,
  ENVELOPE_MEDIA_TYPE,
  ENVELOPE_FILE_NAME,
  ENVELOPE_SCHEME,
  MAX_UPLOAD_SOURCE_BYTES,
  BLOSSOM_AUTH_KIND,
  FILE_EVENT_KIND,
  UPLOAD_AUTHORISATION_LIFETIME_SECONDS,
} from './attachment.js'
export type {
  DecryptedEnvelope,
  DecryptedEnvelopeBlob,
  FetchAttachmentOptions,
  EnvelopeSource,
  EncryptEnvelopeOptions,
  EncryptedEnvelope,
  EncryptedEnvelopeBlob,
  BlossomDescriptor,
  UploadEnvelopeOptions,
} from './attachment.js'
export { cleanFileName, sniffKind, assessAttachment, classifyAttachment, familyLabel, labelPhrase } from './attachment-safety.js'
export type { CleanedFileName, SniffKind, AttachmentInput, AttachmentDecision, FamilyLabel } from './attachment-safety.js'
export { mintTurnCredential } from './turn.js'
export type { TurnCredential } from './turn.js'
export { needsForwarding, selectForwarder, DEFAULT_HEADROOM } from './forwarder.js'
export type { CapacityEstimate } from './forwarder.js'
export type { ForwarderRef, IceServerRef } from './types.js'
export { encodeDescriptorEvent, decodeDescriptorEvent, parseForwarderRef } from './descriptor.js'
export type { EncodeDescriptorOptions, DecodeDescriptorOptions } from './descriptor.js'
export type { RoomDescriptor } from './types.js'
export {
  deriveMediaKey,
  encryptFrame,
  decryptFrame,
  frameIv,
  randomFrameSalt,
  resolveFrameSender,
  unencryptedPrefixLength,
  createFrameEncryptor,
  createFrameDecryptor,
  installTransforms,
  MEDIA_KEY_INFO,
  IV_LENGTH,
  SALT_LENGTH,
  TAG_LENGTH,
  TRAILER_LENGTH,
} from './media-crypto.js'
export type {
  EncodedFrameLike,
  FrameSink,
  FrameTransformer,
  FrameType,
  FrameCryptoOptions,
  FrameEndpointLike,
  TransformablePeerConnection,
  InstallTransformsOptions,
  InstalledTransforms,
} from './media-crypto.js'
export {
  VideoEffect,
  blurRadiusPx,
  clampStrength,
  coverRect,
  decideFrameAction,
  maskToAlpha,
  BLUR_ON_BY_DEFAULT,
  DEFAULT_BLUR_STRENGTH,
  MIN_BLUR_RADIUS_FRACTION,
  MAX_BLUR_RADIUS_FRACTION,
  MAX_CONSECUTIVE_SEGMENT_FAILURES,
} from './video-effects.js'
export type {
  CanvasFactory,
  CanvasLike,
  Context2DLike,
  CoverRect,
  EffectMode,
  EffectStatus,
  FrameAction,
  FrameSourceLike,
  FrameState,
  ImageDataLike,
  MaskAlphaOptions,
  SegmentationMask,
  Segmenter,
  SegmenterFactory,
  VideoEffectOptions,
  VideoEffectState,
} from './video-effects.js'
export {
  VoiceMasker,
  VOICE_PRESETS,
  DEFAULT_VOICE_PRESET,
  IDENTITY_VOICE_SETTINGS,
  FRAME_SIZE as VOICE_FRAME_SIZE,
  HOP_SIZE as VOICE_HOP_SIZE,
  OVERSAMPLING as VOICE_OVERSAMPLING,
  CEPSTRAL_LIFTER,
  MAX_SEMITONES,
  MIN_FORMANT_RATIO,
  MAX_FORMANT_RATIO,
  clampVoiceSettings,
  isIdentitySettings,
  latencySamples,
  presetLatencyMs,
  semitonesToRatio,
  spectralEnvelope,
  spectralEnvelopeInto,
  fftInPlace,
} from './voice-effects.js'
export type { VoicePreset, VoiceSettings, VoiceMaskerOptions } from './voice-effects.js'

export { SpeakingDetector, SpeakingSet, SPEAKING } from './speaking.js'
export type { SpeakingThresholds } from './speaking.js'
export { rms, rmsFromByteTimeDomain } from './audio-level.js'

export {
  DonationLedger,
  DONOR_TIERS,
  ZAP_RECEIPT_KIND,
  ZAP_REQUEST_KIND,
  bolt11Msats,
  creditFromReceipt,
  donorTier,
  fetchZapEndpoint,
  lnurlpUrl,
  ringTier,
  satsOf,
  tallyDonations,
} from './donations.js'
export type {
  CreditOptions,
  DonationLedgerOptions,
  DonorTier,
  FetchZapEndpointOptions,
  RingInput,
  TallyOptions,
  ZapCredit,
  ZapEndpoint,
} from './donations.js'

export { verificationWords, verificationStatus, VERIFY_NAMESPACE } from './verification.js'
export type { KnownParticipant, VerificationStatus, VerificationView, VerificationWords } from './verification.js'
export {
  assessIdentityLookalike,
  authorisedLookalikeContacts,
  damerauLevenshtein,
  normaliseIdentityLabel,
} from './lookalike.js'
export type {
  AuthorisedContactsInput,
  ContactSource,
  KnownIdentityContact,
  LookalikeAssessment,
  LookalikeCandidate,
  LookalikeMatch,
  LookalikeReason,
  LookalikeStatus,
  NormalisedIdentityLabel,
} from './lookalike.js'

export { REACTION_EMOJIS, normaliseReaction, reactionsFor, toggleReaction, reactionText, type ChatReaction } from './reactions.js'

export {
  normaliseMessageRef,
  refOf,
  refKey,
  sameRef,
  validMessageId,
  MAX_MESSAGE_ID_LENGTH,
  EVERYONE,
  MAX_MENTIONS,
  ROOM_MENTION_PATTERN,
  normaliseMentions,
  normaliseInvite,
  MAX_INVITE_LINK_LENGTH,
  namesInText,
  mentionsOf,
  mentionedBy,
  isConversation,
  classifyMessage,
  reachesReader,
  classifyUnread,
  countsAsUnread,
  unreadSplit,
  later,
  resolveConversation,
  retractionText,
  inviteText,
} from './messages.js'
export type { MessageRef, ChatInvite, Named, ResolvedMessage, Conversation, ReachesReaderOptions, UnreadClass, UnreadSplit } from './messages.js'
export { compareMessages, sentAtMillis } from './message-order.js'

export {
  READ_POSITION_KIND,
  READ_POSITION_LABEL,
  readPositionId,
  readPositionPlaintext,
  localSelfCrypt,
  signerSelfCrypt,
  encodeReadPositions,
  encodeReadPositionsLocal,
  decodeReadPositions,
  furtherOn,
  mergeReadPositions,
} from './read-position.js'
export type { ReadPosition, ReadPositions, ReadPositionRecord, SelfCrypt, EncodeReadPositionOptions, DecodeReadPositionOptions } from './read-position.js'

export {
  CALL_BELL_TTL_SECONDS,
  CALL_BELL_FUTURE_SKEW_SECONDS,
  CALL_BELL_MAX_CALL_SECONDS,
  callBellDay,
  callBellTag,
  callBellListenTags,
  callBellContentKey,
  callBellMessage,
  encodeCallBellEvent,
  decodeCallBellEvent,
} from './call-bell.js'
export type { CallBell, CallBellState, EncodeCallBellOptions, DecodeCallBellOptions } from './call-bell.js'

export {
  DELIVERY_RECEIPT_TTL_SECONDS,
  DELIVERY_RECEIPT_FUTURE_SKEW_SECONDS,
  DELIVERY_RECEIPT_SIGNATURE_PREFIX,
  MAX_DELIVERY_RECEIPT_IDS,
  MAX_DELIVERY_RECEIPT_EVENT_BYTES,
  MAX_DELIVERY_RECEIPT_TAGS,
  deliveryReceiptKey,
  deliveryReceiptOuterSecretKey,
  deliveryReceiptIdHash,
  deliveryReceiptDigest,
  encodeDeliveryReceipt,
  decodeDeliveryReceipt,
  ownDeliveryReceipts,
  MAX_DELIVERY_RECEIPT_INDEX,
} from './delivery-receipt.js'
export type { DeliveryReceipt, EncodeDeliveryReceiptOptions, DecodeDeliveryReceiptOptions } from './delivery-receipt.js'

export { localPeerCrypt, dmPolicy, isDmPolicy, dmPeer, sealInvite, openInvite, preferredDm, peerCryptPubkey } from './dm.js'
export type { PeerCrypt, SealInviteOptions, OpenInviteOptions } from './dm.js'
export {
  GIFT_WRAP_KIND,
  MAX_PRIVATE_MIGRATION_BYTES,
  MAX_PRIVATE_MIGRATION_EVENTS,
  PRIVATE_MIGRATION_KIND,
  PRIVATE_MIGRATION_REPLY_KIND,
  SEAL_KIND,
  createPrivateMigrationRequest,
  readPrivateMigrationReply,
  submitPrivateMigrationRequest,
} from './private-migration.js'
export type { PrivateMigrationIdentity, PrivateMigrationOperation, PrivateMigrationReply, PrivateMigrationRequest } from './private-migration.js'

export { ContextVault } from './context.js'
export * from './assignments.js'
export { AssignmentLog } from './assignment-log.js'
export type { AssignmentStorage, AssignmentLogOptions, AssignmentReaderOptions, AssignmentLogSnapshot } from './assignment-log.js'
export { createJournalStorage, shouldCompactJournal } from './journal-storage.js'
export type { JournalImage, JournalStorage, IncrementalJournalStorage, JournalHead, JournalSegment, JournalRef, JournalKeyValueStore, JournalStorageOptions, JournalCompactionStats } from './journal-storage.js'
export type { ContextScope, ContextRole, ContextIdentity, ContextGrant, ContextPolicy, ContextRecord, ContextPointer, ContextView, ContextVaultOptions, ContextRetrievalOptions, ContextRetrieval, ContextLink } from './context.js'

export { encodeMemberPass, decodeMemberPass, encodeServicePolicy, decodeServicePolicy, deriveServiceKey, deriveServiceRoom, normaliseServiceAudience } from './service-admission.js'
export type { MemberPass, ServicePolicy, ServiceAudience, ServicePermission, ServiceType } from './service-admission.js'

export { ProjectDirectory } from './project-directory.js'
export type { ProjectDirectoryStorage, ProjectDirectorySnapshot, SharedProject } from './project-directory.js'
export { PROJECT_APP, PROJECT_KIND, PROJECT_WRAP_KIND, projectKey, projectId, projectAuthority, projectRecord, signProject, projectForRecipient, wrapProject, unwrapProject } from './projects.js'
export type { ProjectIdentity, ProjectMember, ProjectRoom, ProjectDefinition, ProjectReference, ProjectRevision, ProjectRecord } from './projects.js'
export { PROJECT_LOGO_APP, MAX_PROJECT_LOGO_BYTES, MAX_PROJECT_LOGO_WRAP_BYTES, projectLogoRecord, signProjectLogo, wrapProjectLogo, unwrapProjectLogo, type ProjectLogoContext, type ProjectLogoRecord } from './project-logo.js'

export type { RelayAuthentication, RelayPoolOptions } from './relay-auth.js'

export { normaliseArtwork, normaliseOutgoingArtwork, artworkFallbackText, MAX_CHAT_ARTWORK, MAX_ARTWORK_LABEL_LENGTH } from './artwork.js'
export type { ChatArtwork } from './artwork.js'
export { ROOM_BOARDS_CHANNEL, encodeRoomBoard, decodeRoomBoard, type RoomBoard, type RoomBoardMessage } from './room-boards.js'
export {
  ROOM_BOARD_CHANNEL, ROOM_BOARD_GENESIS, ROOM_BOARD_CACHE_KEY_INFO, MAX_BOARD_PART_BYTES, MAX_BOARD_PARTS, MAX_BOARD_BLOB_BYTES,
  BoardAssembler, memoryRoomBoardStorage, roomBoardGenesis, roomBoardRecordId, splitBoardBlob, validBoardPart,
  type BoardBlob, type BoardBlobKind, type BoardPart, type RoomBoardRecord, type RoomBoardStorage,
} from './room-board-wire.js'
// The log itself is reached through `RoomSession.board()`, which loads it
// (and the document library behind it) on first use.
export type { RoomBoardLog, RoomBoardLogOptions, RoomBoardStatus } from './room-board-log.js'
