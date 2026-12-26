import { lazy } from 'react';
import { defineClientPlugin } from '@qq-harness/client-sdk';
const MemoryWorkspace = lazy(() => import('./workspace.js').then((m) => ({ default: m.MemoryWorkspace })));

export default defineClientPlugin({
  id: 'agent-memory',
  requires: ['console-chats'],
  setup(ctx) {
    ctx.slot('conversation.detail.tabs', {
      id: 'memory',
      title: '记忆',
      order: 40,
      component: MemoryWorkspace,
    });
  },
});
