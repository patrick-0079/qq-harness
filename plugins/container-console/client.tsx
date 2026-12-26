import { lazy } from 'react';
import { defineClientPlugin } from '@qq-harness/client-sdk';
import { Navigate } from 'react-router-dom';
const Containers = lazy(() => import('./views.js').then((m) => ({ default: m.Containers })));

export default defineClientPlugin({
  id: 'container-console',
  requires: ['console-chats'],
  setup(ctx) {
    ctx.page({
      id: 'containers-redirect',
      path: '/containers',
      title: '容器旧地址',
      hidden: true,
      component: () => <Navigate to="/settings/containers" replace />,
    });
    ctx.page({
      id: 'containers',
      parentId: 'settings',
      path: '/settings/containers',
      title: '容器',
      icon: 'container',
      order: 45,
      component: Containers,
    });
    ctx.slot('conversation.detail.settings', {
      id: 'containers',
      title: '容器',
      order: 60,
      component: Containers,
    });
  },
});
