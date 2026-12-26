import { lazy } from 'react';
import { defineClientPlugin } from '@qq-harness/client-sdk';
const TopicSettings = lazy(() => import('./views.js').then((m) => ({ default: m.TopicSettings })));

export default defineClientPlugin({
  id: 'conversation-proactive',
  requires: ['console-chats'],
  setup(ctx) {
    ctx.slot('conversation.detail.settings', {
      id: 'proactive',
      title: '主动话题',
      order: 65,
      component: TopicSettings,
    });
  },
});
