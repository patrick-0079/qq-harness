import { lazy } from 'react';
import { defineClientPlugin } from '@qq-harness/client-sdk';
const Messages = lazy(() => import('./views.js').then((m) => ({ default: m.Messages })));
const Statistics = lazy(() => import('./views.js').then((m) => ({ default: m.Statistics })));
const ChatPage = lazy(() => import('./views.js').then((m) => ({ default: m.ChatPage })));
const ChatSettingsPanel = lazy(() => import('./settings.js').then((m) => ({ default: m.ChatSettingsPanel })));
const ToolManager = lazy(() => import('./tools.js').then((m) => ({ default: m.ToolManager })));

export default defineClientPlugin({
  id: 'console-chats',
  setup(ctx) {
    ctx.defineSlot('conversation.detail.tabs');
    ctx.defineSlot('conversation.detail.settings');
    ctx.defineSlot('conversation.detail.header-actions');
    ctx.defineSlot('conversation.list.row-actions');
    ctx.slot('conversation.detail.tabs', {
      id: 'messages',
      title: '消息存档',
      order: 10,
      component: Messages,
    });
    ctx.slot('conversation.detail.tabs', {
      id: 'stats',
      title: '统计',
      order: 80,
      component: Statistics,
    });
    ctx.slot('conversation.detail.tabs', {
      id: 'settings',
      title: '设置',
      order: 100,
      component: ChatSettingsPanel,
    });
    ctx.page({
      id: 'tools',
      path: '/tools',
      title: '内置工具',
      icon: 'tools',
      order: 25,
      component: () => <ToolManager standalone />,
    });
    ctx.page({
      id: 'chats',
      path: '/chats',
      title: '会话',
      icon: 'chats',
      order: 10,
      component: ChatPage,
    });
  },
});
