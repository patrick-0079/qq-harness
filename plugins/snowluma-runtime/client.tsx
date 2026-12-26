import { lazy } from 'react';
import { defineClientPlugin } from '@qq-harness/client-sdk';
const SnowlumaPage = lazy(() => import('./views.js').then((m) => ({ default: m.SnowlumaPage })));

export default defineClientPlugin({
  id: 'snowluma-runtime',
  setup(ctx) {
    ctx.page({
      id: 'snowluma',
      path: '/snowluma',
      title: 'SnowLuma',
      icon: 'snowflake',
      order: 28,
      component: SnowlumaPage,
    });
  },
});
