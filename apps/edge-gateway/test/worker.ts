// Entry point for the test Worker. Re-exports the Durable Object classes under test, so `runInDurableObject`
// and the namespaces in `test/wrangler.test.jsonc` can resolve them.
export { WorktreeMutex, SwarmFlowState, RealtimeRoom } from '@galelight/adapter-cloudflare';
export { BillingGuardDurableObject } from '../src/billing/billing-guard';
export { GatewayKvEntry } from '../src/kv/gateway-kv-entry';
export { CollabDocumentDO } from '../src/collab/collab-document.do';
export { ChatRoomDO } from '../src/realtime/chat-room.do';
export { UserNotificationDO } from '../src/realtime/user-notification.do';

export default {
  fetch(): Response {
    return new Response('gitvise test worker', { status: 404 });
  },
} satisfies ExportedHandler;
