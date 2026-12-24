/** Private group calls that a node forwards. Present only on a node that
 * offers them. Every request is signed by the device or keeper that sends it. */
export const CALL_ROUTES = {
  identity: '/node/v1/call/identity', members: '/node/v1/call/members', open: '/node/v1/call/open', renew: '/node/v1/call/renew',
  withdraw: '/node/v1/call/withdraw', offer: '/node/v1/call/offer', select: '/node/v1/call/select',
} as const
/** A 32-person offer is about 71 KB as JSON. A kept connection can also carry
 * 136 retired sections, so allow three times that and no more. */
export const CALL_OFFER_BYTES = 262_144, CALL_ANSWER_BYTES = 131_072
