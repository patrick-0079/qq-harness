import { lazy } from 'react';
import { defineClientPlugin } from '@qq-harness/client-sdk';
const QqPortablePage = lazy(() => import('./page.js').then((m) => ({ default: m.QqPortablePage })));

export default defineClientPlugin({
  id: 'qq-portable',
  setup(ctx) {
    ctx.page({
      id: 'qq-portable',
      path: '/qq-portable',
      title: '便携 QQ',
      icon: 'qq',
      order: 27,
      component: QqPortablePage,
    });
  },
});
