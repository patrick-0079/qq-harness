import { lazy } from 'react';
import { defineClientPlugin } from '@qq-harness/client-sdk';
const Operations = lazy(() => import('./views.js').then((m) => ({ default: m.Operations })));

export default defineClientPlugin({
  id: 'ops-control',
  setup(ctx) {
    ctx.page({
      id: 'operations',
      path: '/operations',
      title: '运维控制台',
      icon: 'tools',
      order: 70,
      component: Operations,
    });
  },
});
