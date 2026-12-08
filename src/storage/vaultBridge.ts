import type { VaultScan } from '../core/vault/load';
import type { VaultOp, VaultOpResult } from '../core/vault/plan';

export interface VaultChange {
  // a page file, or a folder when dir is set
  path: string;
  // null when the path no longer exists
  text: string | null;
  mtime: number;
  birthtime: number;
  dir?: boolean;
  // set for files other than pages, such as images
  other?: boolean;
}

export interface VaultFileInfo {
  path: string;
  size: number;
  mtime: number;
}

export interface VaultCatalogFileVersion {
  size: number | null;
  modified: number | null;
  identity: string | null;
}

export type VaultFileRenameStatus =
  'renamed' | 'notFound' | 'blocked' | 'invalidResource' | 'stale' | 'exists' | 'unavailable' | 'failed';

export interface VaultFileRenameResult {
  generation: number;
  status: VaultFileRenameStatus;
  path: string | null;
}

// everything the vault storage needs from the file system, the desktop shell provides it
export interface VaultBridge {
  readonly root: string;
  scan(): Promise<VaultScan>;
  // runs operations in order and stops at the first one that fails, the result has one entry per attempt
  apply(ops: VaultOp[]): Promise<VaultOpResult[]>;
  readText(path: string): Promise<string | null>;
  readBytes(path: string): Promise<ArrayBuffer | null>;
  // creates a new file, never replaces one
  createFile(path: string, data: ArrayBuffer): Promise<void>;
  // writes over a file that is already there, failing when it is gone
  replaceFile?(path: string, data: ArrayBuffer): Promise<void>;
  exists(path: string): Promise<boolean>;
  listFiles(dir: string): Promise<VaultFileInfo[]>;
  /** Returns paths proven to be regular vault files using metadata only. */
  listRegularFiles?(paths: readonly string[]): Promise<readonly string[]>;
  /** Reads path identity metadata only; null means the path is absent or its identity is unavailable. */
  fileVersion?(path: string): Promise<VaultCatalogFileVersion | null>;
  renameCatalogFile?(
    path: string,
    name: string,
    generation: number,
    expected: VaultCatalogFileVersion,
  ): Promise<VaultFileRenameResult>;
  onChange(listener: (changes: VaultChange[]) => void): () => void;
  fileUrl(path: string): string | null;
}
