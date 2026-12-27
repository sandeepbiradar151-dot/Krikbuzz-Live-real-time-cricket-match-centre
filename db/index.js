// Storage selector. With no DATABASE_URL the server runs on the in-memory store, so `npm start` needs no external services.
export const nullStore = {
  saveUser() {}, saveBall() {}, saveCommentary() {}, savePrediction() {}, saveScore() {}, saveChat() {},
  loadAll: async () => ({ users: [], balls: [], predictions: [], scores: [], chat: [] }),
  flush: async () => {}, close: async () => {},
};

export async function createStore(databaseUrl) {
  if (!databaseUrl) return nullStore;
  const { createPgStore } = await import('./postgres.js');
  return createPgStore(databaseUrl);
}
