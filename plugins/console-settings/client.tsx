import { lazy } from 'react';
import { defineClientPlugin } from '@qq-harness/client-sdk';
import { Navigate } from 'react-router-dom';
const GlobalForm = lazy(() => import('./views.js').then((m) => ({ default: m.GlobalForm })));
const Prompts = lazy(() => import('./views.js').then((m) => ({ default: m.Prompts })));
const SearchSettings = lazy(() => import('./search.js').then((m) => ({ default: m.SearchSettings })));

export default defineClientPlugin({
  id: 'console-settings',
  setup(ctx) {
    ctx.defineSlot('settings.model.extra');
    ctx.defineSlot('settings.persona.actions');
    ctx.page({
      id: 'prompts',
      path: '/prompts',
      title: '提示词管理',
      icon: 'document',
      order: 25,
      component: Prompts,
    });
    ctx.page({
      id: 'settings',
      path: '/settings',
      title: '设置',
      icon: 'settings',
      order: 30,
      component: () => <Navigate to="/settings/runtime" replace />,
    });
    for (const [id, title, component] of [
      ['runtime', '运行与调度', () => <GlobalForm section="runtime" />],
      ['model', '模型接入', () => <GlobalForm section="model" />],
      ['access', '会话准入', () => <GlobalForm section="access" />],
      ['search', '联网搜索', SearchSettings],
    ] as const)
      ctx.page({
        id: 'settings-' + id,
        parentId: 'settings',
        path: '/settings/' + id,
        title,
        order: 30,
        component,
      });
  },
});
