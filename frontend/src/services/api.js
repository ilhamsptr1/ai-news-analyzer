/**
 * api.js - Central API service layer.
 * Routes production HTTPS sites (Netlify) directly to same-origin /api functions,
 * avoiding stale localtunnel env vars and providing automatic retry + clear errors.
 */

function resolveApiBaseUrl() {
  const rawEnv = (import.meta.env.VITE_API_URL || '').trim().replace(/\/+$/, '');
  const isStaleTunnel = rawEnv.includes('loca.lt');
  const isBrowser = typeof window !== 'undefined';

  if (isBrowser) {
    const protocol = window.location.protocol;
    const isCapacitor =
      protocol === 'capacitor:' ||
      Boolean(window.Capacitor && window.Capacitor.isNativePlatform?.());

    if (isCapacitor) {
      if (rawEnv && !isStaleTunnel) return rawEnv;
      return 'https://ilham-ainewsanalyzer.ilhamsptr.workers.dev';
    }

    // Any HTTPS deployment (Netlify, custom domain, etc.): always prefer same-origin /api
    // unless a non-localtunnel, non-localhost external API URL was explicitly configured.
    if (protocol === 'https:') {
      if (!rawEnv || isStaleTunnel || rawEnv.includes('127.0.0.1') || rawEnv.includes('localhost')) {
        return '';
      }
      return rawEnv;
    }
  }

  if (rawEnv && !isStaleTunnel) {
    return rawEnv;
  }
  return 'http://127.0.0.1:8000';
}

export const API_BASE_URL = resolveApiBaseUrl();

const REQUEST_TIMEOUT_MS = 55000;

class ApiError extends Error {
  constructor(status, detail) {
    super(detail);
    this.name = 'ApiError';
    this.status = status;
    this.detail = detail;
  }
}

function getFallbackErrorMessage(status, serverDetail) {
  if (serverDetail && typeof serverDetail === 'string' && serverDetail.trim()) {
    return serverDetail.trim();
  }
  switch (status) {
    case 400: return 'Permintaan tidak valid. Pastikan URL berita sudah benar.';
    case 401: return 'Sesi telah habis. Silakan login kembali.';
    case 403: return 'Akses ditolak. Situs berita menolak pengambilan otomatis.';
    case 404: return 'Halaman atau data tidak ditemukan.';
    case 409: return 'Data sudah ada (konflik).';
    case 422: return 'Konten artikel tidak dapat diekstrak dari halaman tersebut.';
    case 429: return 'Terlalu banyak permintaan. Silakan tunggu sebentar lalu coba lagi.';
    case 500: return 'Terjadi kesalahan internal pada server analisis.';
    case 502: return 'Situs berita sumber tidak dapat dihubungi saat ini.';
    case 504: return 'Situs berita sumber terlalu lama merespons (timeout).';
    default: return `Terjadi kesalahan (HTTP ${status}). Silakan coba lagi.`;
  }
}

function isRetryableStatus(status) {
  return status === 502 || status === 503 || status === 504;
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function request(path, options = {}, { retries = 1, returnResponseMeta = false } = {}) {
  const url = `${API_BASE_URL}${path}`;
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch(url, {
        ...options,
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(options.headers || {}),
        },
      });
      clearTimeout(timer);

      const contentType = response.headers.get('content-type') || '';
      const isJson = contentType.includes('application/json');
      const data = isJson ? await response.json().catch(() => ({})) : {};

      if (!response.ok) {
        const detail = getFallbackErrorMessage(response.status, data?.detail);
        const apiErr = new ApiError(response.status, detail);
        if (isRetryableStatus(response.status) && attempt < retries) {
          lastError = apiErr;
          await sleep(1200);
          continue;
        }
        throw apiErr;
      }

      if (!isJson) {
        throw new ApiError(
          502,
          'Respons server bukan JSON yang valid. Pastikan fungsi backend sudah aktif.'
        );
      }

      if (returnResponseMeta) {
        return { data, status: response.status };
      }
      return data;
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof ApiError) {
        throw err;
      }

      const isTimeout = err?.name === 'AbortError';
      const friendly = isTimeout
        ? 'Permintaan melebihi batas waktu. Situs berita mungkin lambat, silakan coba lagi.'
        : 'Tidak dapat terhubung ke server analisis. Periksa koneksi internet Anda lalu coba lagi.';

      lastError = new ApiError(isTimeout ? 504 : 0, friendly);
      if (attempt < retries) {
        await sleep(1200);
        continue;
      }
      throw lastError;
    }
  }

  throw lastError || new ApiError(0, 'Gagal menghubungi server analisis.');
}

async function get(path) {
  return request(path, { method: 'GET' }, { retries: 1 });
}

async function post(path, body, opts = {}) {
  return request(
    path,
    { method: 'POST', body: JSON.stringify(body) },
    { retries: 1, ...opts }
  );
}

export async function checkHealth() {
  return get('/api/health');
}

export async function extractArticle(url) {
  return post('/api/articles/extract', { url });
}

export async function extractArticleWithStatus(url) {
  const { data, status } = await post('/api/articles/extract', { url }, { returnResponseMeta: true });
  return { article: data, isDuplicate: status === 200 };
}

export async function listArticles(skip = 0, limit = 20) {
  return get(`/api/articles?skip=${skip}&limit=${limit}`);
}

export async function analyzeArticle(url, topKeywords = 10) {
  return post('/api/articles/analyze', { url, top_keywords: topKeywords });
}

export async function getAnalysisHistory(params = {}) {
  const queryParams = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      queryParams.append(key, value);
    }
  }
  const queryString = queryParams.toString();
  const path = `/api/analyses${queryString ? '?' + queryString : ''}`;
  return get(path);
}

export async function getAnalysisDetail(id) {
  return get(`/api/analyses/${id}`);
}

export async function getDashboardStats() {
  return get('/api/dashboard/stats');
}

export default {
  checkHealth,
  extractArticle,
  extractArticleWithStatus,
  listArticles,
  analyzeArticle,
  getAnalysisHistory,
  getAnalysisDetail,
  getDashboardStats,
};
