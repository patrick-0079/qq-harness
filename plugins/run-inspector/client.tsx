import { lazy } from 'react';
import { defineClientPlugin } from '@qq-harness/client-sdk';
const Records = lazy(() => import('./views.js').then((m) => ({ default: m.Records })));
const Cancel = lazy(() => import('./views.js').then((m) => ({ default: m.Cancel })));

export default defineClientPlugin({
  id: 'run-inspector',
  requires: ['console-chats'],
  setup(ctx) {
    ctx.slot('conversation.detail.tabs', {
      id: 'runs',
      title: '运行记录',
      order: 0,
      component: Records,
    });
    ctx.slot('conversation.detail.header-actions', {
      id: 'cancel',
      component: Cancel,
    });
  },
});
