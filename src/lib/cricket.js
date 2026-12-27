// Cricket maths shared by the UI. Mirrors the server: overs count legal balls only.
export const BUCKETS = ['0-5', '6-10', '11+'];

export const legalOf = overs => {
  const [o, b] = overs.split('.').map(Number);
  return o * 6 + b;
};

// The over fans may predict: the first over whose first ball has not been bowled yet.
export const nextOverOf = legal => (legal % 6 === 0 ? legal / 6 : Math.floor(legal / 6) + 1);

// Exact bucket 10, adjacent bucket 3, otherwise 0.
export const scoreFor = (pick, actual) => {
  const d = Math.abs(pick - actual);
  return d === 0 ? 10 : d === 1 ? 3 : 0;
};
