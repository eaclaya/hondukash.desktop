import axios from 'axios';
import { db } from './db';

const api = axios.create({
  timeout: 15000,
});

api.interceptors.request.use(
  async (config) => {
    // Read custom API URL if configured in Dexie, otherwise fallback to local server default
    const apiUrlRecord = await db.syncState.get('apiUrl');
    config.baseURL = apiUrlRecord?.value || 'http://localhost:8000';

    // Read token if logged in
    const tokenRecord = await db.syncState.get('token');
    if (tokenRecord?.value) {
      config.headers.Authorization = `Bearer ${tokenRecord.value}`;
    }

    config.headers['Content-Type'] = 'application/json';
    config.headers.Accept = 'application/json';

    return config;
  },
  (error) => {
    return Promise.reject(error);
  }
);

// Large-catalog tenants can page through hundreds of sync requests in one
// pull (see useSync.ts) — the backend's api rate limiter (60/min in
// production, unlimited in local/testing) will start rejecting requests with
// 429 well before a sync like that finishes. Without a retry here, one 429
// used to abort the entire pullAllData() run, silently leaving whichever
// entity hadn't synced yet (tax rates, price lists, ...) stale or empty.
const MAX_RETRIES = 5;

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const { config, response } = error;
    if (!config || response?.status !== 429) {
      return Promise.reject(error);
    }

    const retryCount = (config.__retryCount ?? 0) + 1;
    if (retryCount > MAX_RETRIES) {
      return Promise.reject(error);
    }
    config.__retryCount = retryCount;

    const retryAfterHeader = response.headers?.['retry-after'];
    const retryAfterSeconds = retryAfterHeader ? parseInt(retryAfterHeader, 10) : NaN;
    const waitMs = Number.isFinite(retryAfterSeconds)
      ? retryAfterSeconds * 1000
      : Math.min(1000 * 2 ** (retryCount - 1), 15000);

    await delay(waitMs);

    return api(config);
  }
);

export default api;
