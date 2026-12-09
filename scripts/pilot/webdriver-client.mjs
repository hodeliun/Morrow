import { writeFile } from 'node:fs/promises';

export const DRIVER_ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';

export class WebDriver {
  constructor(port) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError('WebDriver port is invalid');
    this.base = `http://127.0.0.1:${port}`;
    this.sessionId = null;
  }

  async request(method, endpoint, body) {
    if (typeof endpoint !== 'string' || !endpoint.startsWith('/') || endpoint.startsWith('//') || endpoint.includes('\\')) {
      throw new TypeError('WebDriver endpoint must be a local absolute path');
    }
    const response = await fetch(`${this.base}${endpoint}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json; charset=utf-8' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(35_000),
    });
    const raw = await response.text();
    if (Buffer.byteLength(raw, 'utf8') > 2 * 1024 * 1024) throw new Error('WebDriver response exceeded its byte limit');
    let data;
    try { data = raw ? JSON.parse(raw) : {}; } catch { throw new Error(`WebDriver returned non-JSON: ${raw.slice(0, 500)}`); }
    if (!response.ok || data.value?.error) {
      throw new Error(`WebDriver ${method} ${endpoint}: ${data.value?.error ?? response.status} ${data.value?.message ?? raw}`);
    }
    return data.value;
  }

  async createSession(binary) {
    const value = await this.request('POST', '/session', {
      capabilities: {
        alwaysMatch: {
          browserName: 'wry',
          'tauri:options': { application: binary, args: [] },
        },
      },
    });
    if (typeof value?.sessionId !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(value.sessionId)) {
      throw new Error('WebDriver did not return a valid session ID');
    }
    this.sessionId = value.sessionId;
    return value;
  }

  async status() {
    return this.request('GET', '/status');
  }

  async title() {
    return this.request('GET', this.path('/title'));
  }

  async currentUrl() {
    return this.request('GET', this.path('/url'));
  }

  path(suffix) {
    if (!this.sessionId) throw new Error('WebDriver session is not active');
    return `/session/${this.sessionId}${suffix}`;
  }

  async execute(script, args = []) {
    return this.request('POST', this.path('/execute/sync'), { script, args });
  }

  async refresh() {
    await this.request('POST', this.path('/refresh'), {});
  }

  async elements(selector) {
    return this.request('POST', this.path('/elements'), { using: 'css selector', value: selector });
  }

  async element(selector) {
    const elements = await this.elements(selector);
    if (!elements.length) throw new Error(`Element not found: ${selector}`);
    return elements[0][DRIVER_ELEMENT] ?? elements[0].ELEMENT;
  }

  async click(selector) {
    const id = await this.element(selector);
    return this.request('POST', this.path(`/element/${id}/click`), {});
  }

  async clear(selector) {
    const id = await this.element(selector);
    return this.request('POST', this.path(`/element/${id}/clear`), {});
  }

  async sendKeys(selector, text) {
    const id = await this.element(selector);
    return this.request('POST', this.path(`/element/${id}/value`), { text, value: [...text] });
  }

  async text(selector) {
    const id = await this.element(selector);
    return this.request('GET', this.path(`/element/${id}/text`));
  }

  async attribute(selector, name) {
    const id = await this.element(selector);
    return this.request('GET', this.path(`/element/${id}/attribute/${encodeURIComponent(name)}`));
  }

  async screenshot(file) {
    const value = await this.request('GET', this.path('/screenshot'));
    if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
      throw new Error('WebDriver screenshot is not strict base64');
    }
    const bytes = Buffer.from(value, 'base64');
    if (bytes.length < 8 || !bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
      throw new Error('WebDriver screenshot is not a PNG image');
    }
    await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
    return { sizeBytes: bytes.length };
  }

  async closeSession() {
    if (!this.sessionId) return;
    try { await this.request('DELETE', `/session/${this.sessionId}`); } finally { this.sessionId = null; }
  }
}
