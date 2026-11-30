const CALL_STATES = {
  CALL_CREATED: 'CALL_CREATED',
  CALL_INITIATED: 'CALL_INITIATED',
  CALL_RINGING: 'CALL_RINGING',
  CALL_ANSWERED: 'CALL_ANSWERED',
  CALL_CONNECTING: 'CALL_CONNECTING',
  CALL_CONNECTED: 'CALL_CONNECTED',
  CALL_DECLINED: 'CALL_DECLINED',
  CALL_REJECTED: 'CALL_REJECTED',
  CALL_TIMEOUT: 'CALL_TIMEOUT',
  MISSED: 'MISSED',
  CALL_CANCELLED: 'CALL_CANCELLED',
  CALL_FAILED: 'CALL_FAILED',
  FAILED: 'FAILED',
  CALL_ENDED: 'CALL_ENDED',
};

const ACTIVE_CALL_STATES = [
  CALL_STATES.CALL_CREATED,
  CALL_STATES.CALL_INITIATED,
  CALL_STATES.CALL_RINGING,
  CALL_STATES.CALL_ANSWERED,
  CALL_STATES.CALL_CONNECTING,
  CALL_STATES.CALL_CONNECTED,
];

const RINGING_CALL_STATES = [
  CALL_STATES.CALL_CREATED,
  CALL_STATES.CALL_INITIATED,
  CALL_STATES.CALL_RINGING,
];

const TERMINAL_CALL_STATES = [
  CALL_STATES.CALL_DECLINED,
  CALL_STATES.CALL_REJECTED,
  CALL_STATES.CALL_TIMEOUT,
  CALL_STATES.MISSED,
  CALL_STATES.CALL_CANCELLED,
  CALL_STATES.CALL_FAILED,
  CALL_STATES.FAILED,
  CALL_STATES.CALL_ENDED,
];

const VALID_TRANSITIONS = {
  [CALL_STATES.CALL_CREATED]: [
    CALL_STATES.CALL_RINGING,
    CALL_STATES.CALL_CANCELLED,
    CALL_STATES.CALL_TIMEOUT,
    CALL_STATES.MISSED,
    CALL_STATES.CALL_FAILED,
    CALL_STATES.FAILED,
  ],
  [CALL_STATES.CALL_INITIATED]: [
    CALL_STATES.CALL_RINGING,
    CALL_STATES.CALL_ANSWERED,
    CALL_STATES.CALL_CONNECTED,
    CALL_STATES.CALL_DECLINED,
    CALL_STATES.CALL_REJECTED,
    CALL_STATES.CALL_CANCELLED,
    CALL_STATES.CALL_TIMEOUT,
    CALL_STATES.MISSED,
    CALL_STATES.CALL_ENDED,
    CALL_STATES.CALL_FAILED,
    CALL_STATES.FAILED,
  ],
  [CALL_STATES.CALL_RINGING]: [
    CALL_STATES.CALL_ANSWERED,
    CALL_STATES.CALL_CONNECTING,
    CALL_STATES.CALL_CONNECTED,
    CALL_STATES.CALL_DECLINED,
    CALL_STATES.CALL_REJECTED,
    CALL_STATES.CALL_TIMEOUT,
    CALL_STATES.MISSED,
    CALL_STATES.CALL_CANCELLED,
    CALL_STATES.CALL_ENDED,
    CALL_STATES.CALL_FAILED,
    CALL_STATES.FAILED,
  ],
  [CALL_STATES.CALL_ANSWERED]: [
    CALL_STATES.CALL_CONNECTING,
    CALL_STATES.CALL_CONNECTED,
    CALL_STATES.CALL_ENDED,
    CALL_STATES.CALL_FAILED,
    CALL_STATES.FAILED,
  ],
  [CALL_STATES.CALL_CONNECTING]: [
    CALL_STATES.CALL_CONNECTED,
    CALL_STATES.CALL_ENDED,
    CALL_STATES.CALL_FAILED,
    CALL_STATES.FAILED,
  ],
  [CALL_STATES.CALL_CONNECTED]: [
    CALL_STATES.CALL_ENDED,
    CALL_STATES.CALL_FAILED,
    CALL_STATES.FAILED,
  ],
};

function isTerminalCallState(status) {
  return TERMINAL_CALL_STATES.includes(status);
}

function canTransitionCallState(fromState, toState) {
  const allowed = VALID_TRANSITIONS[fromState];
  return Array.isArray(allowed) && allowed.includes(toState);
}

function getAllowedSourceStates(targetState) {
  return Object.keys(VALID_TRANSITIONS).filter((from) =>
    VALID_TRANSITIONS[from].includes(targetState)
  );
}

/**
 * Atomically transitions a CallSession using compare-and-set on status.
 * Returns { transitioned, session, alreadyInTarget, reason }
 */
async function transitionCallSession(
  CallSessionModel,
  callSessionId,
  targetState,
  updates = {},
  allowedSourceStates = null
) {
  if (!callSessionId || !targetState) {
    return { transitioned: false, session: null, reason: 'INVALID_ARGS' };
  }

  const fromStates = Array.isArray(allowedSourceStates)
    ? allowedSourceStates
    : getAllowedSourceStates(targetState);

  if (!fromStates.length) {
    return { transitioned: false, session: null, reason: 'INVALID_TARGET_STATE' };
  }

  const updated = await CallSessionModel.findOneAndUpdate(
    {
      callSessionId,
      status: { $in: fromStates },
    },
    {
      $set: {
        ...updates,
        status: targetState,
      },
    },
    { returnDocument: 'after' }
  );

  if (updated) {
    return { transitioned: true, session: updated, alreadyInTarget: false };
  }

  const current = await CallSessionModel.findOne({ callSessionId });
  if (!current) {
    return { transitioned: false, session: null, reason: 'NOT_FOUND' };
  }

  return {
    transitioned: false,
    session: current,
    alreadyInTarget: current.status === targetState,
    reason: isTerminalCallState(current.status) ? 'ALREADY_TERMINAL' : 'INVALID_TRANSITION',
  };
}

/**
 * Atomically terminates all active (non-terminal) CallSessions for the given bookingId(s).
 */
async function terminateActiveBookingCalls(CallSessionModel, bookingIds, endReason = 'superseded') {
  const ids = (Array.isArray(bookingIds) ? bookingIds : [bookingIds]).filter(Boolean);
  if (!ids.length) return { modifiedCount: 0 };
  return CallSessionModel.updateMany(
    {
      bookingId: { $in: ids },
      status: { $in: ACTIVE_CALL_STATES },
    },
    {
      $set: {
        status: CALL_STATES.CALL_ENDED,
        endedAt: new Date(),
        endReason,
      },
    }
  );
}

module.exports = {
  CALL_STATES,
  ACTIVE_CALL_STATES,
  RINGING_CALL_STATES,
  TERMINAL_CALL_STATES,
  VALID_TRANSITIONS,
  isTerminalCallState,
  canTransitionCallState,
  getAllowedSourceStates,
  transitionCallSession,
  terminateActiveBookingCalls,
};
