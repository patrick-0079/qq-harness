import { defineClientPlugin } from '@qq-harness/client-sdk';
import { lazy } from 'react';
const Trigger = lazy(() => import('./trigger.js'));
export default defineClientPlugin({
  id: 'conversation-manual',
  requires: ['console-chats'],
  setup(ctx) {
    ctx.slot('conversation.detail.header-actions', {
      id: 'manual-trigger',
      order: 5,
      component: (props) => <Trigger {...props} compact />,
    });
    ctx.slot('conversation.detail.settings', {
      id: 'manual-trigger',
      title: '手动触发',
      order: 66,
      component: Trigger,
    });
  },
});
