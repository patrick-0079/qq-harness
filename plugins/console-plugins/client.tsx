import { lazy } from 'react';
import { defineClientPlugin } from '@qq-harness/client-sdk';
const Plugins = lazy(() => import('./views.js').then((m) => ({ default: m.Plugins })));

export default defineClientPlugin({
  id: 'console-plugins',
  setup(ctx) {
    ctx.page({
      id: 'plugins',
      path: '/plugins',
      title: '插件',
      icon: 'plugins',
      order: 20,
      component: Plugins,
    });
  },
});
