import { lazy } from 'react';
import { defineClientPlugin } from '@qq-harness/client-sdk';
import { Contributions } from './contributions.js';
export { Declarative } from './contributions.js';
export const ExtensionRepository = lazy(() =>
  import('./views.js').then((m) => ({ default: m.ExtensionRepository })),
);

export default defineClientPlugin({
  id: 'extension-system',
  requires: ['console-chats', 'console-settings', 'console-overview'],
  setup(ctx) {
    ctx.defineSlot('extensions.manager-panels');
    ctx.page({
      id: 'extensions',
      path: '/extensions',
      title: '扩展仓库',
      icon: 'extensions',
      order: 25,
      component: ExtensionRepository,
    });
    ctx.slot('conversation.detail.settings', {
      id: 'v2-extensions',
      title: '会话扩展',
      order: 80,
      component: ExtensionRepository,
    });
    ctx.slot('conversation.detail.header-actions', {
      id: 'v2-actions',
      order: 80,
      component: ({ context }) => (
        <Contributions point="page.chatmanage.session-detail.header-actions" context={context} />
      ),
    });
    ctx.slot('conversation.list.row-actions', {
      id: 'v2-row-actions',
      component: ({ context }) => (
        <Contributions point="page.chatmanage.session-list.row-actions" context={context} />
      ),
    });
    ctx.slot('conversation.detail.settings', {
      id: 'v2-contributions',
      title: '扩展面板',
      order: 85,
      component: ({ context }) => (
        <>
          <Contributions point="page.chatmanage.session-detail.tabs" context={context} />
          <Contributions point="page.chatmanage.session-settings.sections" context={context} />
        </>
      ),
    });
    ctx.slot('shell.header.actions', {
      id: 'v2-status',
      component: () => <Contributions point="shell.status.right" />,
    });
    ctx.slot('shell.nav.extra', {
      id: 'v2-nav',
      component: () => <Contributions point="shell.nav.primary" />,
    });
    ctx.slot('settings.model.extra', {
      id: 'v2-model',
      component: ({ context }) => <Contributions point="page.settings.model.extra" context={context} />,
    });
    ctx.slot('settings.persona.actions', {
      id: 'v2-prompts',
      component: ({ context }) => <Contributions point="page.prompts.editor.actions" context={context} />,
    });
    ctx.slot('overview.summary.extra', {
      id: 'v2-usage',
      component: ({ context }) => <Contributions point="page.usage.summary.cards" context={context} />,
    });
  },
});
