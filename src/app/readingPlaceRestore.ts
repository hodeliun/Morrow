export class PendingRestoreCancels<Owner extends object> {
  private readonly pending = new WeakMap<Owner, () => void>();

  replace(owner: Owner, cancel: () => void): void {
    this.pending.get(owner)?.();
    this.pending.set(owner, cancel);
  }

  isCurrent(owner: Owner, cancel: () => void): boolean {
    return this.pending.get(owner) === cancel;
  }

  finish(owner: Owner, cancel: () => void): boolean {
    if (!this.isCurrent(owner, cancel)) return false;
    this.pending.delete(owner);
    return true;
  }
}
