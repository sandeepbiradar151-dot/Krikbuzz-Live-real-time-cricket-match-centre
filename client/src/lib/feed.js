// Pure feed reducer. Balls are keyed by seq, so replayed balls are ignored.
// Commentary messages also carry a seq, but they only attach text to an existing ball.
// lastSeq moves only on balls, so commentary never changes the resume point.
export const initialFeed = { bySeq: {}, lastSeq: 0 };

export function applyMessage(state, msg) {
  if (msg.type === 'ball') {
    if (state.bySeq[msg.seq]) return state; // duplicate from a reconnect replay
    return { bySeq: { ...state.bySeq, [msg.seq]: msg }, lastSeq: Math.max(state.lastSeq, msg.seq) };
  }
  if (msg.type === 'commentary') {
    const ball = state.bySeq[msg.seq];
    if (!ball) return state;
    return { ...state, bySeq: { ...state.bySeq, [msg.seq]: { ...ball, commentary: msg.text } } };
  }
  return state; // other events are handled by the app, not the feed
}
