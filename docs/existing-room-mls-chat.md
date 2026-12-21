# Moving an existing room’s main chat to MLS

This is a candidate for testing with a disposable room. It moves the
main text conversation one device at a time. The original room keeps its
name, invitation, history, files, calls and other channels. Earlier content
retains its existing protection. An old invitation never grants MLS access.

## Before moving

Use updated clients and a keeper with its original state. Use a home with
an active restore witness. Enable Private groups on each device and sign in
with the account used for the original room. Create one private group,
invite each device separately, compare safety words and verify the whole
roster. Wait for pending joins and sends to finish. Save or clear drafts.

Confirm the participants agree to the change. Each new MLS group has its own
membership, administrators and device removals. Removing someone from one
room does not remove them from the other. Older clients and devices without
the move receipt can still post to the earlier chat. A new browser profile
or a device with cleared storage needs the receipt again. There is no
room-wide switch preventing older clients from writing.

The new composer supports text. Files, polls, reactions and replies to older
messages do not carry across. Keep the original room for access to files
and calls. Do not apply the move if this split would interrupt the group.

## Confirm the destination

1. Open Room details and select **Move chat to MLS**. Select the group.
   Compare the source room ID and destination on each device. A group name
   or a local session identifier cannot identify the destination.
2. The keeper independently checks both values and the reviewed group.
   On the keeper host, use a private terminal with shell history and terminal
   recording disabled. Run the following with the two checked identifiers.

   ```sh
   kithmoot-agent keeper-mls --state "$STATE" --room-id "$ROOM_ID" --mls-target "$TARGET"
   ```

3. Privately distribute the returned code to the verified participants.
   The command publishes nothing. The keeper records the code in
   `<state>.mls-move` with owner-only permissions. Repeating the same
   request reads the same record. A conflicting or unreadable record stops
   the command. Back up the record with the original keeper state.
4. Paste the code only into the move dialogue. Confirm the move on each
   device. Reopen the original room after restarting the app. Verify that
   the original main chat is read-only and opens the correct private group.
   Check that an unavailable group or disabled MLS leaves that chat paused.

The device stores the signed receipt across account changes. It authorises
no group access. The app checks the original authority, group and home on
the local device. The room keeper receives a SHA-256 commitment over the
shared group identifier and home, never an MLS secret or a Welcome.

## Acceptance before a live move

Use a test room with real devices. Prove two-way delivery over the intended
network, restart, offline catch-up, revocation and a held witness. Check
that stale group membership, a changed roster during confirmation, a wrong
keeper and a mismatched destination cannot move the chat. Verify old history,
file retrieval and calls separately. A successful transport check alone
cannot establish any of these room behaviours.
