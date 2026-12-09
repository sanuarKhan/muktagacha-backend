import type { HttpFn } from './courier.types.js';

export type Recorded = { url: string; method: string; headers: Record<string, string>; body: any };

// Fake HTTP: routes are matched in order by (method, url substring/regex).
// Every request is recorded so tests can assert the exact request shape.
export function fakeHttp(
  routes: { method?: string; match: string | RegExp; status?: number; body?: any; times?: number }[],
) {
  const calls: Recorded[] = [];
  const used = new Map<number, number>();
  const http: HttpFn = async (url, init) => {
    calls.push({
      url,
      method: init.method,
      headers: init.headers,
      body: init.body ? JSON.parse(init.body) : undefined,
    });
    const idx = routes.findIndex((r, i) => {
      if (r.method && r.method !== init.method) return false;
      const hit = typeof r.match === 'string' ? url.includes(r.match) : r.match.test(url);
      if (!hit) return false;
      if (r.times !== undefined && (used.get(i) ?? 0) >= r.times) return false;
      return true;
    });
    if (idx < 0) throw new Error(`fakeHttp: unexpected ${init.method} ${url}`);
    used.set(idx, (used.get(idx) ?? 0) + 1);
    const r = routes[idx];
    const status = r.status ?? 200;
    const text = r.body === undefined ? '' : typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  };
  return { http, calls };
}
