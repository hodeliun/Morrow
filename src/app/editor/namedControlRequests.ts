import type { NamedControlType, PageId } from '../../core/model';

export interface NamedControlConfigRequest {
  type: NamedControlType;
}
type Listener = (request: NamedControlConfigRequest) => void;
const pending = new WeakMap<object, Map<string, NamedControlConfigRequest>>();
const listeners = new WeakMap<object, Map<string, Set<Listener>>>();
const key = (pageId: PageId, controlId: string) => `${pageId}\u0000${controlId}`;

export function requestNamedControlConfiguration(
  owner: object,
  pageId: PageId,
  controlId: string,
  request: NamedControlConfigRequest,
): void {
  const id = key(pageId, controlId);
  const values = pending.get(owner) ?? new Map<string, NamedControlConfigRequest>();
  values.set(id, request);
  pending.set(owner, values);
  const callbacks = [...(listeners.get(owner)?.get(id) ?? [])];
  for (const listener of callbacks) listener(request);
  if (callbacks.length) cancelNamedControlConfigurationRequest(owner, pageId, controlId);
}

export function listenForNamedControlConfiguration(
  owner: object,
  pageId: PageId,
  controlId: string,
  listener: Listener,
): () => void {
  const id = key(pageId, controlId);
  const owners = listeners.get(owner) ?? new Map<string, Set<Listener>>();
  const callbacks = owners.get(id) ?? new Set<Listener>();
  callbacks.add(listener);
  owners.set(id, callbacks);
  listeners.set(owner, owners);
  const request = pending.get(owner)?.get(id);
  if (request) {
    cancelNamedControlConfigurationRequest(owner, pageId, controlId);
    listener(request);
  }
  return () => {
    callbacks.delete(listener);
    if (!callbacks.size) owners.delete(id);
    if (!owners.size) listeners.delete(owner);
  };
}

export function cancelNamedControlConfigurationRequest(owner: object, pageId: PageId, controlId: string): void {
  const values = pending.get(owner);
  if (!values) return;
  values.delete(key(pageId, controlId));
  if (!values.size) pending.delete(owner);
}
