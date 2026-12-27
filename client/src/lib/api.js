const API_BASE = (import.meta.env.VITE_API_URL || '').replace(/\/$/, '');
const TOKEN_KEY = 'krik.token';
const USER_KEY = 'krik.user';

export const session = {
  get token() { return localStorage.getItem(TOKEN_KEY); },
  get user() { try { return JSON.parse(localStorage.getItem(USER_KEY)); } catch { return null; } },
  save(token, user) { localStorage.setItem(TOKEN_KEY, token); localStorage.setItem(USER_KEY, JSON.stringify(user)); },
  clear() { localStorage.removeItem(TOKEN_KEY); localStorage.removeItem(USER_KEY); },
};

export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// Returns { status, data }. Throws ApiError on any non-2xx response.
export async function request(path, { method = 'GET', body, auth = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const token = session.token;
  if (auth && token) headers.Authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'Cannot reach the server. Is npm start running on port 3000?');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // The server restarts clear sessions, so a 401 with a stored token means the session is gone.
    if (res.status === 401 && auth && token) {
      session.clear();
      window.dispatchEvent(new Event('krik:logout'));
    }
    throw new ApiError(res.status, data.error || `Request failed (${res.status})`);
  }
  return { status: res.status, data };
}

export const api = (path, opts) => request(path, opts).then(r => r.data);
