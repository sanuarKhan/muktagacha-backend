import { CourierApiError, type HttpFn } from './courier.types.js';

export const defaultHttp: HttpFn = (url, init) => fetch(url, init as RequestInit);

export interface CallOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
}

export interface CallResult<T = any> {
  status: number;
  ok: boolean;
  data: T;
}

// One HTTP call with a timeout and JSON parsing. Never throws on non-2xx -
// adapters decide what a given status means (e.g. Pathao 401 = refresh).
// Throws CourierApiError(status 0) on network failure/timeout.
export async function callJson<T = any>(
  http: HttpFn,
  url: string,
  opts: CallOptions = {},
): Promise<CallResult<T>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 20000);
  try {
    const res = await http(url, {
      method: opts.method ?? 'GET',
      headers: {
        Accept: 'application/json',
        ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.headers ?? {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let data: any = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text.slice(0, 500) };
      }
    }
    return { status: res.status, ok: res.ok, data };
  } catch (e: any) {
    const reason = e?.name === 'AbortError' ? 'timed out' : 'could not be reached';
    throw new CourierApiError(`The courier server ${reason}. Please try again in a minute.`, 0);
  } finally {
    clearTimeout(timer);
  }
}

// Pull a human-readable message out of the many error shapes couriers use
// (Laravel validation `errors: {field: [msg]}`, `message`, `error.description`).
export function extractMessage(data: any, fallback: string): string {
  if (!data || typeof data !== 'object') return fallback;
  const errs = data.errors;
  if (errs && typeof errs === 'object' && !Array.isArray(errs)) {
    const first = Object.values(errs).flat()[0];
    if (typeof first === 'string' && first) return first;
  }
  if (typeof errs === 'string' && errs) return errs;
  if (typeof data.message === 'string' && data.message) return data.message;
  if (typeof data.error === 'string' && data.error) return data.error;
  if (data.error?.description) return String(data.error.description);
  return fallback;
}

export function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}

export function last4(v: string): string {
  return v.length <= 4 ? '••••' : `••••${v.slice(-4)}`;
}

export function normalizeSlug(raw: string): string {
  return str(raw)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}
