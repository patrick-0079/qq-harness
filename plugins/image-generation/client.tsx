import { lazy } from 'react';
import { defineClientPlugin } from '@qq-harness/client-sdk';
import { Navigate } from 'react-router-dom';
const ConversationImages = lazy(() => import('./views.js').then((m) => ({ default: m.ConversationImages })));
const GlobalSettings = lazy(() => import('./views.js').then((m) => ({ default: m.GlobalSettings })));
const ChatSettingsForm = lazy(() => import('./views.js').then((m) => ({ default: m.ChatSettingsForm })));

export default defineClientPlugin({
  id: 'image-generation',
  requires: ['console-settings', 'console-chats'],
  setup(ctx) {
    ctx.page({
      id: 'image-generation-queue',
      path: '/image-generation',
      title: '生图队列',
      hidden: true,
      component: () => <Navigate to="/chats?tab=image-generation" replace />,
    });
    ctx.slot('conversation.detail.tabs', {
      id: 'image-generation',
      title: 'AI生图',
      order: 25,
      component: ConversationImages,
    });
    ctx.slot('settings.model.extra', { id: 'image-generation', order: 20, component: GlobalSettings });
    ctx.slot('conversation.detail.settings', {
      id: 'image-generation',
      title: 'AI生图',
      order: 64,
      component: ChatSettingsForm,
    });
  },
});
