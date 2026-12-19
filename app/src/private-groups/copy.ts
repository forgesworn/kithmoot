/**
 * Every string the Private groups screens show, keyed by the spec's copy ids.
 * `{name}`-style placeholders are filled by `fill`. British English, sentence
 * case, no em dashes. `scripts/check-private-groups-copy.mjs` scans the values
 * for the forbidden words.
 */
const BASE = {
  // P0 Settings > Relays
  'C-P0-1': 'Private groups',
  'C-P0-2': 'Small groups that use your home box. Off until you turn it on. Turning it off keeps your groups on this device.',
  'C-P0-3': "Private groups are still off. This device couldn't save the change. Check storage settings and try again.",
  'C-P0-4': 'Private groups',
  'C-P0-5': 'Set up this device',
  'C-P0-6': 'Ready on {home}',
  'C-P0-7': 'This device needs attention',

  // P1 Private groups settings
  'C-P1-1': 'Private groups',
  'C-P1-2': 'This device',
  'C-P1-3': 'Ready',
  'C-P1-4': 'Not set up',
  'C-P1-5': 'Set up',
  'C-P1-6': 'Renew by {date}',
  'C-P1-7': 'Renew now',
  'C-P1-8': "This device's key has expired. Renew it to keep sending.",
  'C-P1-9': 'Home box',
  'C-P1-10': 'Connected',
  'C-P1-11': "Can't reach it right now",
  'C-P1-12': 'Your devices',
  'C-P1-13': 'This device',
  'C-P1-14': 'Other device',
  'C-P1-15': 'Remove this device',
  'C-P1-16': 'Restore protection',
  'C-P1-17': 'Your home box keeps a record that lets this device notice if its saved data is lost, restored from a backup, copied to another device or rolled back. If that happens, this device has to rejoin each group, using a new invitation.',
  'C-P1-18': 'This device needs to rejoin its groups.',
  'C-P1-19': 'Sign in to use Private groups.',
  'C-P1-20': 'Sign in',
  'C-P1-21': 'Private groups are paused while a Tor-only room is open.',

  // P2 Set up
  'C-P2-1': 'Set up Private groups',
  'C-P2-2': 'Private groups use a home box that you or someone you know runs. Everyone in a group uses the same home box.',
  'C-P2-3': 'Home box',
  'C-P2-3a': 'Use {home}',
  'C-P2-3b': 'Use a home pass',
  'C-P2-3c': 'A home pass comes from the person who runs the home box. If that\'s you, make one on your home box.',
  'C-P2-4': 'Restore protection',
  'C-P2-5': 'Device key',
  'C-P2-5a': 'Your signer will ask you once to approve a key for this device. It lasts 30 days and KithMoot renews it while the app is open.',
  'C-P2-6': "Your signer can't set up Private groups. They need a remote signer or Bark. Your ordinary rooms are not affected.",
  'C-P2-7': 'Set up',
  'C-P2-7a': 'Setting up…',
  'C-P2-8': "Ready. If this device's saved data is ever lost, restored, copied or rolled back, it will need a new invitation to each group.",
  'C-P2-8a': 'Done',
  'C-P2-9': "Waiting for your home box's keeper to approve this device. Send them this request privately.",
  'C-P2-9a': 'Copy request',
  'C-P2-10': "Setup stopped. What's already done is saved. Try again to carry on.",
  'C-P2-10a': 'Try again',
  'C-P2-11': 'That home pass has expired or was already used. Ask for a new one.',
  'C-P2-12': "That home box didn't answer. Check it's switched on and connected, then try again.",

  // P3 Chats
  'C-P3-1': 'Private groups',
  'C-P3-2': 'New private group',
  'C-P3-3': 'Join a private group',
  'C-P3-4': 'No private groups yet.',
  'C-P3-4a': 'Start one, or join with an invitation from someone you know.',
  'C-P3-4b': 'New private group',
  'C-P3-4c': 'Join a private group',
  'C-P3-4d': 'Only the person who runs the home box can start a group in this version.',
  'C-P3-5': 'Private group',
  'C-P3-6': 'Waiting to be added',
  'C-P3-7': 'Not sent yet',
  'C-P3-8': 'Needs rejoining',
  'C-P3-9': 'You were removed',
  'C-P3-10': 'Home box unreachable',

  // P4 New private group
  'C-P4-1': 'New private group',
  'C-P4-2': 'Group name',
  'C-P4-3': 'On {home}',
  'C-P4-4': 'Create group',
  'C-P4-4a': 'Creating…',
  'C-P4-5': 'Cancel',
  'C-P4-6': 'Give the group a name.',
  'C-P4-7': "The group couldn't be created. Nothing was sent. Try again.",
  'C-P4-8': 'Set up Private groups on this device first.',

  // P5 Conversation
  'C-P5-1': 'Private group · {n} members',
  'C-P5-1a': 'Private group · 1 member',
  'C-P5-2': 'Everyone in this group can read this and write here too. Messages travel through {home}.',
  'C-P5-2a': 'No messages yet. Say hello.',
  'C-P5-2b': 'Invite a person',
  'C-P5-3': 'Checking for messages…',
  'C-P5-4': 'Checking for new messages…',
  'C-P5-5': "Some earlier messages couldn't be loaded.",
  'C-P5-5a': 'Try again',
  'C-P5-6': "Older messages aren't kept on this device.",
  'C-P5-7': "Can't reach {home}. Messages will send when it's back.",
  'C-P5-7a': 'Try now',
  'C-P5-7b': 'Connected again',
  'C-P5-8': '{home} refused this device.',
  'C-P5-8a': 'Check this device',
  'C-P5-9': 'The home box asked KithMoot to slow down. Trying again shortly.',
  'C-P5-10': 'Private groups are paused while a Tor-only room is open.',
  'C-P5-11': 'Say something',
  'C-P5-12': 'Send',
  'C-P5-13': 'Sending…',
  'C-P5-14': 'Delivered to home box',
  'C-P5-15': 'Not sent yet: {reason}',
  'C-P5-15a': 'Details',
  'C-P5-16': 'Not sent: {reason}',
  'C-P5-16a': 'Copy text',
  'C-P5-17': "Waiting to be added. {inviter}'s app adds you next time it's open.",
  'C-P5-18': 'You were removed from this group.',
  'C-P5-18a': 'Forget group',
  'C-P5-19': 'Sending is paused until your lost device is removed from this group.',
  'C-P5-20': "Approve this device's update to keep sending.",
  'C-P5-20a': 'Review',
  'C-P5-21': 'This group needs renewing by {date}. Open KithMoot on this device before then.',
  'C-P5-22': 'Message not sent yet',
  'C-P5-22a': 'KithMoot keeps trying while the app is open. It sends this message once {reason}.',
  'C-P5-22b': "This message can't be sent: {reason}.",
  'C-P5-22c': 'Close',
  'C-P5-23': 'Back to chats',
  'C-P5-24': 'More for this group',
  'C-P5-25': 'Group info',

  // Hold and failure reasons
  'hold:box-unreachable': 'waiting for the home box',
  'hold:earlier-held': 'waiting for an earlier message',
  'hold:update-required': 'this device needs to update first',
  'hold:consent-needed': 'waiting for your approval',
  'hold:credential-expired': "this device's key has expired",
  'hold:compromised-hold': 'paused until your lost device is removed',
  'hold:paused-tor-only': 'paused while a Tor-only room is open',
  'hold:refused': 'the home box refused it',
  'hold:unknown-outcome': 'checking whether it arrived',
  'fail:group-ended': 'the group has ended',
  'fail:removed': 'you were removed',
  'fail:fenced': 'this device needs to rejoin',

  // P6 Group info
  'C-P6-1': 'Group info',
  'C-P6-1a': 'Private group on {home}',
  'C-P6-1b': 'Edit name',
  'C-P6-2': 'Invite a person',
  'C-P6-2a': "Only the home box's keeper can add people in this version.",
  'C-P6-3': 'Members · {n}',
  'C-P6-3a': 'Admin',
  'C-P6-3b': 'you',
  'C-P6-3c': 'Adding…',
  'C-P6-3d': 'Removing…',
  'C-P6-3e': 'Invitation pending · Expires in {hours} hours',
  'C-P6-3f': 'Cancel invitation',
  'C-P6-4': 'Leave group',
  'C-P6-4a': 'Leave {group}?',
  'C-P6-4b': "This device stops getting messages from this group and forgets it. An admin still has to remove you, so members may see you listed until then. To come back you'll need a new invitation.",
  'C-P6-4c': 'Leave',
  'C-P6-4d': 'Cancel',
  'C-P6-5': "You're the only admin. Make someone else an admin before you leave.",
  'C-P6-5a': 'Choose a new admin',
  'C-P6-6': 'Ends on {date}',
  'C-P6-7': 'Save',
  'C-P6-8': 'Group name',

  // P7 Invite a person
  'C-P7-0': 'Invite a person',
  'C-P7-0a': 'Who are you inviting?',
  'C-P7-0b': 'Their name (only on this device)',
  'C-P7-0c': "{name} needs KithMoot with Private groups turned on in Settings. They'll choose Join a private group.",
  'C-P7-1': 'How will you swap codes?',
  'C-P7-1a': 'Together',
  'C-P7-1b': "You're with them and can show each other your screens.",
  'C-P7-1c': 'Not together',
  'C-P7-1d': "You'll copy codes into a private chat you already trust, such as a messaging app. Don't paste them into a KithMoot room or anywhere public.",
  'C-P7-2': 'Give {name} a home pass',
  'C-P7-2a': '{name} already uses this home box.',
  'C-P7-3': "Get {name}'s join code",
  'C-P7-4': 'Give {name} the invitation',
  'C-P7-5': "Get {name}'s reply",
  'C-P7-6': 'Adding {name}…',
  'C-P7-7': '{name} is in the group.',
  'C-P7-8': "That isn't {name}'s join code. Ask them to show it again.",
  'C-P7-9': "This reply doesn't match your invitation to {name}. Ask them to show it again.",
  'C-P7-10': 'This invitation has expired. Start again to make a new one.',
  'C-P7-10a': 'Start again',
  'C-P7-11': "{name} couldn't be added. Your invitation is kept. Try again.",
  'C-P7-12': 'Waiting for {name}',
  'C-P7-13': 'Copy',
  'C-P7-14': 'Copied.',
  'C-P7-15a': "Paste {name}'s join code",
  'C-P7-15b': "Paste {name}'s reply",
  'C-P7-16': 'Inviting {name}',
  'C-P7-17': 'Step {i} of {n}: {step}',
  'C-P7-18': 'Next',
  'C-P7-19': 'Stop inviting {name}?',

  // P8 Join a private group
  'C-P8-1': 'Join a private group',
  'C-P8-2': 'Use a home pass',
  'C-P8-3': 'Show your join code',
  'C-P8-3a': 'Show this to the person inviting you, or copy it to them in a private chat.',
  'C-P8-3b': 'Copy join code',
  'C-P8-4': 'Get the invitation',
  'C-P8-5': 'From {inviter}',
  'C-P8-5a': 'Not in your contacts',
  'C-P8-6': "This looks like {contact}, but it's a different key. Check with them before you join.",
  'C-P8-7': '{group} · {n} members',
  'C-P8-8': 'Safety code',
  // Owner decision S1 (19 December 2026): each person says their own phrase.
  // The spec's C-P8-8a ("They should see the same words") is replaced by these.
  'C-P8-8b': 'Say these words to {inviter} on a call or in person: {phrase}',
  'C-P8-8c': '{inviter} should say: {phrase}',
  'C-P8-8d': "If {inviter} doesn't say exactly those words, don't join.",
  'C-P8-9': 'Join group',
  'C-P8-9a': 'Decline',
  'C-P8-10': 'Give your reply',
  'C-P8-11': "Waiting to be added. {inviter}'s app adds you next time it's open.",
  'C-P8-12': "This invitation is for a different device. Ask {inviter} to start again with this device's join code.",
  'C-P8-13': 'This invitation has expired. Ask {inviter} for a new one.',
  'C-P8-14': 'This invitation was cancelled or changed. Ask {inviter} for a new one.',
  'C-P8-15': "This invitation comes from someone whose key was withdrawn. It can't be used.",
  'C-P8-16a': 'The words match',
  'C-P8-16b': "They don't match",
  'C-P8-17': "Don't join. Someone may be pretending to be {inviter}. Talk to them another way before you try again.",
  'C-P8-18': 'The inviter',
  'C-P8-19': 'Next',

  // P9 Code exchange sheet
  'C-P9-1': 'Show this to {name}',
  'C-P9-2': "Scan {name}'s code",
  'C-P9-3': 'Code {i} of {n}',
  'C-P9-4': 'Received {i} of {n}',
  'C-P9-5a': 'Pause',
  'C-P9-5b': 'Play',
  'C-P9-5c': 'Next code',
  'C-P9-6': 'Copy instead',
  'C-P9-7': 'Paste instead',
  'C-P9-8': 'Use this',
  'C-P9-9': 'Keep your screen private. Anyone who sees this code could try to use it.',
  'C-P9-10': "KithMoot can't use the camera. Allow camera access in your settings, or paste instead.",
  'C-P9-11': 'These codes come from two different transfers. Start the scan again.',
  'C-P9-12': 'Close',
  'C-P9-13': "KithMoot private group invitation. Paste it in KithMoot. Don't post it anywhere public.",
  'C-P9-14': 'For your privacy, KithMoot cleared the pasted code while you were away. Paste it again.',
  'C-P9-15': 'Scan instead',
  'C-P9-16': 'Show instead',
  'C-P9-17': 'Received all {n} codes',
  'C-P9-18': "That isn't a code KithMoot can use here. Check you copied all of it.",
  'C-P9-19': 'Paste here',
  'C-P9-20': 'Point the camera at the other screen.',
  'C-P9-21': 'Copy home pass',

  // Ordinary room composer
  'C-RM-1': "This looks like a private group code. Codes aren't sent in rooms, because rooms travel through relays. Send it in the private chat you agreed instead.",

  // P10 Member detail and confirmations
  'C-P10-1': 'Remove from group',
  'C-P10-2a': 'Remove {name}?',
  'C-P10-2b': "{name}'s devices will be taken out of the group. Messages {name} already received stay with them. They'd need a new invitation to come back.",
  'C-P10-2c': 'Remove',
  'C-P10-2d': 'Cancel',
  'C-P10-3': 'What we know',
  'C-P10-3b': 'Continue removal',
  'C-P10-4a': 'Admin on {k} of {n} devices',
  'C-P10-4b': 'A group needs at least one admin.',
  'C-P10-4e': 'Make admin',
  'C-P10-4f': 'Remove admin',
  'C-P10-5': 'This device is lost or might be in someone else\'s hands',
  'C-P10-5a': 'KithMoot removes it straight away and pauses your sending in its groups until that\'s done.',
  'C-P10-6a': 'Remove this device?',
  'C-P10-6b': 'It will be taken out of {n} groups on this home box. Messages it already received stay on it.',

  // P11 Rejoin needed
  'C-P11-1': 'This device needs to rejoin {group}',
  'C-P11-2': "This device's saved data no longer matches what your home box recorded. That happens after data is lost, restored from a backup, copied from another device or rolled back. Ask an admin for a new invitation.",
  'C-P11-3': 'Join again',
  'C-P11-4': 'Forget group',

  // Names used in labels only
  'home:own': 'your home box',
  'home:owner': "{owner}'s home box",
} as const

export type CopyId = keyof typeof COPY

/** Fills `{placeholders}`. A missing value is left visible, so a mistake is not hidden. */
export function fill(template: string, values: Record<string, string | number> = {}): string {
  return template.replace(/\{(\w+)\}/g, (whole, key: string) => key in values ? String(values[key]) : whole)
}

export function copy(id: CopyId, values?: Record<string, string | number>): string {
  return fill(COPY[id], values)
}

export function holdReason(reason: string): string {
  return COPY[`hold:${reason}` as CopyId] ?? COPY['hold:unknown-outcome']
}

export function failureReason(reason: string): string {
  return COPY[`fail:${reason}` as CopyId] ?? COPY['fail:fenced']
}

// Added by the screens: strings the spec's tables do not name but its flows need.
export const EXTRA = {
  'C-P1-15a': 'Remove',
  'C-P1-22': 'This device needs attention.',
  'C-CN-1': 'Approve this request?',
  'C-CN-2': 'Approve',
  'C-CN-3': 'Cancel',
  'C-P2-13': 'Waiting for your approval',
  'C-P2-14': 'In progress',
  'C-P2-15': 'Waiting',
  'C-P2-16': 'Done',
  'C-P2-17': 'Which home box?',
  'C-P2-18': 'Paste or scan the home pass.',
  'C-P3-11': 'Private groups',
  'C-P3-12': 'Pin',
  'C-P3-13': 'Unpin',
  'C-P3-14': 'Mark as read',
  'C-P3-15': 'More for {name}',
  'C-P3-16': 'Open {name}',
  'C-P3-17': 'Set up Private groups on this device first.',
  'C-P3-18': 'Set up',
  'C-P3-19': 'Sign in to use Private groups.',
  'C-P6-9': 'Pending',
  'C-P6-10': 'Make someone else an admin',
  'C-P6-11': 'Close',
  'C-P5-26': 'Say something',
  'C-P5-27': 'Checking for messages…',
  'C-P5-28': 'Connected again',
  'C-P10-7': 'Member',
  'C-P10-8': 'Close',
} as const
export function extra(id: keyof typeof EXTRA, values?: Record<string, string | number>): string {
  return fill(EXTRA[id], values)
}

export const MORE = {
  'C-P5-29': "Held: this device's key has expired",
  'C-P5-30': 'Jump to latest',
  'C-P5-31': 'Waiting to be added',
  'C-P5-32': 'The inviter',
  'C-P5-33': 'Conversation',
  'C-P5-34': 'Message',
} as const


export const FLOW = {
  'C-P8-20': 'Paste the invitation',
  'C-P8-21': 'Your invitation',
  'C-P7-20': 'Working…',
  'C-P7-21': 'The invitation could not be made. Try again.',
  'C-P7-22': 'Close',
  'C-P8-22': 'Close',
} as const

export const COPY = { ...BASE, ...EXTRA, ...MORE, ...FLOW } as const
