import { Music2, Video } from 'lucide-react';
import { describe, expect, it } from 'vitest';
import { emptyWorkspace } from '../../core/model';
import { routeHash } from '../router';
import { describeTab } from './TabBar';

describe('media tab metadata', () => {
  it.each([
    ['Audio/Voice Session.mp3', 'Voice Session.mp3', Music2],
    ['Clips/Walk-through.webm', 'Walk-through.webm', Video],
  ])('describes %s with its readable filename and media icon', (path, title, icon) => {
    const hash = routeHash({ name: 'media', path, vaultId: 'media-vault-a' });
    const tab = describeTab(hash, emptyWorkspace());

    expect(tab.title).toBe(title);
    expect(tab.icon.type).toBe(icon);
  });
});
