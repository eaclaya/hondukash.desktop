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

export default api;
