// Grounding checks for AI-written text. A line passes only if:
//  - every number in it appears in the ball's facts (no invented numbers),
//  - it names the batter or bowler,
//  - the event it describes (wicket, four, six, dot ball, run count) matches the ball.

const lastWord = name => name.split(' ').pop().toLowerCase();
const mentions = (text, name) => {
  const t = text.toLowerCase();
  return t.includes(name.toLowerCase()) || t.includes(lastWord(name));
};

export function numbersOk(text, facts) {
  const allowed = JSON.stringify(facts).match(/\d+/g) || [];
  return (text.match(/\d+/g) || []).every(n => allowed.includes(n));
}

export function checkCommentary(text, ball) {
  const { type, cycle, commentary, ...facts } = ball;
  const reasons = [];
  if (!numbersOk(text, facts)) reasons.push('invented number');
  if (!mentions(text, ball.batter) && !mentions(text, ball.bowler)) reasons.push('names neither batter nor bowler');
  if (/\b(out|wicket)\b/i.test(text) && !ball.wicket) reasons.push('claims a wicket that did not fall');
  if (ball.wicket && !/\b(out|wicket|bowled|caught|dismissed)\b/i.test(text)) reasons.push('misses the wicket');
  if (/\b(four|boundary)\b/i.test(text) && ball.runs !== 4) reasons.push('claims a four that was not hit');
  if (/\bsix\b/i.test(text) && ball.runs !== 6) reasons.push('claims a six that was not hit');
  if (/\b(dot|no run)\b/i.test(text) && ball.runs !== 0) reasons.push('claims a dot ball that was not one');
  const count = text.match(/(\d+)\s+runs?\b/i);
  if (count && Number(count[1]) !== ball.runs) reasons.push('wrong run count');
  return { ok: reasons.length === 0, reasons };
}
