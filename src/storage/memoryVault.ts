// an in memory vault with the same rules as the desktop shell, used by tests
import type { VaultScan } from '../core/vault/load';
import { dirname, isHiddenPath, isPageFile, MORROW_DIR } from '../core/vault/paths';
import type { VaultOp, VaultOpGuard, VaultOpResult } from '../core/vault/plan';
import type {
  VaultBridge,
  VaultCatalogFileVersion,
  VaultChange,
  VaultFileInfo,
  VaultFileRenameResult,
} from './vaultBridge';

export class MemoryVault implements VaultBridge {
  readonly root = '/vault';
  readonly files = new Map<string, string | ArrayBuffer>();
  readonly dirs = new Set<string>();
  readonly trashed: string[] = [];
  private readonly modifiedAt = new Map<string, number>();
  private readonly identities = new Map<string, string>();
  private listeners = new Set<(changes: VaultChange[]) => void>();
  // real time, so files the tests change look newer than what morrow wrote, as they would on disk
  private clock = Date.now();
  private nextIdentity = 0;

  constructor(initial: Record<string, string> = {}) {
    for (const [path, text] of Object.entries(initial)) this.put(path, text);
  }

  private put(path: string, data: string | ArrayBuffer, mtime = this.clock): void {
    this.files.set(path, data);
    this.modifiedAt.set(path, mtime);
    if (!this.identities.has(path)) this.identities.set(path, `memory:${++this.nextIdentity}`);
    for (let dir = dirname(path); dir; dir = dirname(dir)) this.dirs.add(dir);
  }

  text(path: string): string | undefined {
    const value = this.files.get(path);
    return typeof value === 'string' ? value : undefined;
  }

  modifiedTime(path: string): number | undefined {
    return this.modifiedAt.get(path);
  }

  paths(): string[] {
    return [...this.files.keys()].filter((path) => !path.startsWith(`${MORROW_DIR}/`)).sort();
  }

  async scan(): Promise<VaultScan> {
    const files = [];
    const others = [];
    for (const [path, data] of this.files) {
      if (typeof data === 'string' && isPageFile(path) && !isHiddenPath(path)) {
        files.push({
          path,
          text: data,
          mtime: this.modifiedAt.get(path) ?? this.clock,
          birthtime: this.clock,
        });
      } else if (!isHiddenPath(path)) others.push(path);
    }
    const folders = [...this.dirs]
      .filter((dir) => !isHiddenPath(dir) || dir === '.trash')
      .map((path) => ({
        path,
        mtime: this.modifiedAt.get(path) ?? this.clock,
        empty: ![...this.files.keys(), ...this.dirs].some((other) => other.startsWith(`${path}/`)),
      }));
    const json = (path: string) => {
      const text = this.text(path);
      return text ? (JSON.parse(text) as unknown) : null;
    };
    return {
      files,
      folders,
      others,
      registry: json(`${MORROW_DIR}/workspace.json`),
      recent: json(`${MORROW_DIR}/recent.json`),
    };
  }

  // called after each operation, so a test can have the watcher report files while a save is half done
  midway: ((done: number) => void) | null = null;

  async apply(ops: VaultOp[]): Promise<VaultOpResult[]> {
    const results: VaultOpResult[] = [];
    for (const op of ops) {
      const result = this.applyOne(op);
      results.push(result);
      if (!result.ok) break;
      this.midway?.(results.length);
    }
    return results;
  }

  // what the file watcher would report for files already on disk
  report(paths: string[]): void {
    const reported: VaultChange[] = paths.map((path) => ({
      path,
      text: this.text(path) ?? null,
      mtime: Date.now(),
      birthtime: Date.now(),
    }));
    for (const listener of this.listeners) listener(reported);
  }

  private applyOne(op: VaultOp): VaultOpResult {
    switch (op.op) {
      case 'check': {
        const current = this.text(op.path) ?? null;
        if (current !== op.expect)
          return { ok: false, code: 'conflict', message: 'changed on disk', current };
        return { ok: true };
      }
      case 'write': {
        const guarded = this.checkGuards(op.guards);
        if (guarded) return guarded;
        if (op.expect !== undefined) {
          const current = this.text(op.path) ?? null;
          if (current !== op.expect)
            return { ok: false, code: 'conflict', message: 'changed on disk', current };
        }
        this.clock++;
        this.put(op.path, op.text, this.clock);
        return { ok: true };
      }
      case 'rename': {
        const guarded = this.checkGuards(op.guards);
        if (guarded) return guarded;
        const isFile = this.files.has(op.from);
        const isDir = this.dirs.has(op.from);
        if (!isFile && !isDir)
          return op.optional ? { ok: true } : { ok: false, code: 'error', message: `${op.from} is missing` };
        const caseOnly = op.from.toLowerCase() === op.to.toLowerCase();
        if (!caseOnly && (this.files.has(op.to) || this.dirs.has(op.to)))
          return { ok: false, code: 'exists', message: `${op.to} exists` };
        if (isFile) {
          const data = this.files.get(op.from)!;
          const mtime = this.modifiedAt.get(op.from) ?? this.clock;
          const identity = this.identities.get(op.from);
          this.files.delete(op.from);
          this.modifiedAt.delete(op.from);
          this.identities.delete(op.from);
          this.put(op.to, data, mtime);
          if (identity) this.identities.set(op.to, identity);
        } else {
          for (const [path, data] of [...this.files]) {
            if (!path.startsWith(`${op.from}/`)) continue;
            const mtime = this.modifiedAt.get(path) ?? this.clock;
            const identity = this.identities.get(path);
            this.files.delete(path);
            this.modifiedAt.delete(path);
            this.identities.delete(path);
            this.put(op.to + path.slice(op.from.length), data, mtime);
            if (identity) this.identities.set(op.to + path.slice(op.from.length), identity);
          }
          for (const dir of [...this.dirs]) {
            if (dir === op.from || dir.startsWith(`${op.from}/`)) {
              this.dirs.delete(dir);
              this.dirs.add(op.to + dir.slice(op.from.length));
            }
          }
          for (let dir = dirname(op.to); dir; dir = dirname(dir)) this.dirs.add(dir);
        }
        return { ok: true };
      }
      case 'remove':
        if (this.files.delete(op.path)) {
          this.modifiedAt.delete(op.path);
          this.identities.delete(op.path);
          this.trashed.push(op.path);
        }
        return { ok: true };
      case 'delete':
        {
          const guarded = this.checkGuards(op.guards);
          if (guarded) return guarded;
        }
        this.files.delete(op.path);
        this.modifiedAt.delete(op.path);
        this.identities.delete(op.path);
        return { ok: true };
      case 'rmdir': {
        const busy = [...this.files.keys(), ...this.dirs].some((path) => path.startsWith(`${op.path}/`));
        if (!busy) this.dirs.delete(op.path);
        return { ok: true };
      }
    }
  }

  private checkGuards(guards?: readonly VaultOpGuard[]): VaultOpResult | null {
    for (const guard of guards ?? []) {
      const current = this.text(guard.path) ?? null;
      if (current !== guard.expect)
        return { ok: false, code: 'conflict', message: `${guard.path} changed on disk`, current };
    }
    return null;
  }

  async readText(path: string): Promise<string | null> {
    return this.text(path) ?? null;
  }

  async readBytes(path: string): Promise<ArrayBuffer | null> {
    const value = this.files.get(path);
    if (value === undefined) return null;
    return typeof value === 'string' ? (new TextEncoder().encode(value).buffer as ArrayBuffer) : value;
  }

  async createFile(path: string, data: ArrayBuffer): Promise<void> {
    if (this.files.has(path)) throw new Error(`${path} exists`);
    this.put(path, data);
  }

  async replaceFile(path: string, data: ArrayBuffer): Promise<void> {
    if (!this.files.has(path)) throw new Error(`${path} is gone`);
    this.put(path, data);
  }

  async exists(path: string): Promise<boolean> {
    return this.files.has(path) || this.dirs.has(path);
  }

  async fileVersion(path: string): Promise<VaultCatalogFileVersion | null> {
    const data = this.files.get(path);
    if (data === undefined) return null;
    return {
      size: typeof data === 'string' ? new TextEncoder().encode(data).byteLength : data.byteLength,
      modified: this.modifiedAt.get(path) ?? null,
      identity: this.identities.get(path) ?? null,
    };
  }

  async listFiles(dir: string): Promise<VaultFileInfo[]> {
    return [...this.files]
      .filter(([path]) => path.startsWith(`${dir}/`))
      .map(([path, data]) => ({
        path,
        size: typeof data === 'string' ? data.length : data.byteLength,
        mtime: this.clock,
      }));
  }

  async listRegularFiles(paths: readonly string[]): Promise<readonly string[]> {
    return paths.filter((path) => this.files.has(path) && !this.dirs.has(path) && !isPageFile(path));
  }

  async renameCatalogFile(
    path: string,
    name: string,
    generation: number,
    expected: VaultCatalogFileVersion,
  ): Promise<VaultFileRenameResult> {
    const result = (status: VaultFileRenameResult['status'], nextPath: string | null = null) => ({
      generation,
      status,
      path: nextPath,
    });
    const data = this.files.get(path);
    if (data === undefined) return result('notFound');
    const size = typeof data === 'string' ? new TextEncoder().encode(data).byteLength : data.byteLength;
    if (
      expected.size !== size ||
      expected.modified !== (this.modifiedAt.get(path) ?? null) ||
      !expected.identity || expected.identity !== (this.identities.get(path) ?? null)
    )
      return result('stale');
    const to = [dirname(path), name].filter(Boolean).join('/');
    if (this.files.has(to) || this.dirs.has(to)) return result('exists');
    const [applied] = await this.apply([{ op: 'rename', from: path, to }]);
    return applied?.ok ? result('renamed', to) : result('failed');
  }

  onChange(listener: (changes: VaultChange[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  fileUrl(path: string): string {
    return `memory://${path}`;
  }

  // an edit made by another app, reported the way the file watcher reports it
  external(changes: Record<string, string | null>): void {
    this.clock += 1000;
    const reported: VaultChange[] = [];
    for (const [path, text] of Object.entries(changes)) {
      if (text === null) {
        this.files.delete(path);
        this.modifiedAt.delete(path);
        this.identities.delete(path);
      } else this.put(path, text, this.clock);
      // files other than pages are only named, as the watcher does
      if (isPageFile(path)) reported.push({ path, text, mtime: this.clock, birthtime: this.clock });
      else
        reported.push({
          path,
          text: text === null ? null : '',
          mtime: this.clock,
          birthtime: 0,
          other: true,
        });
    }
    for (const listener of this.listeners) listener(reported);
  }

  // a folder that is no longer there, reported the way the file watcher reports it
  folderGone(path: string): void {
    this.clock += 1000;
    const reported: VaultChange[] = [
      { path, text: null, mtime: this.clock, birthtime: 0, dir: true, other: true },
    ];
    for (const listener of this.listeners) listener(reported);
  }
}
