const sharedState = require('../../src/services/sharedState');

(async () => {
  await sharedState.initSharedState({
    onWsRoomBroadcast: (roomName, payload) => {
      process.send({ type: 'RECEIVED_ROOM', roomName, payload, instanceId: sharedState.INSTANCE_ID });
    },
    onWsUsersBroadcast: (userIds, payload) => {
      process.send({ type: 'RECEIVED_USERS', userIds, payload, instanceId: sharedState.INSTANCE_ID });
    },
    onCacheInvalidate: (scope) => {
      process.send({ type: 'RECEIVED_CACHE_INVALIDATE', scope, instanceId: sharedState.INSTANCE_ID });
    },
  });

  process.send({ type: 'READY', health: sharedState.getSharedStateHealth() });

  process.on('message', async (cmd) => {
    if (!cmd || typeof cmd !== 'object') return;
    if (cmd.action === 'PUBLISH_ROOM') {
      const ok = await sharedState.publishWsRoomBroadcast(cmd.roomName, cmd.payload);
      process.send({ type: 'ACK', id: cmd.id, ok });
    } else if (cmd.action === 'PUBLISH_USERS') {
      const ok = await sharedState.publishWsUsersBroadcast(cmd.userIds, cmd.payload);
      process.send({ type: 'ACK', id: cmd.id, ok });
    } else if (cmd.action === 'PUBLISH_CACHE') {
      const ok = await sharedState.publishCacheInvalidation(cmd.scope);
      process.send({ type: 'ACK', id: cmd.id, ok });
    } else if (cmd.action === 'RATE_LIMIT') {
      const res = await sharedState.checkRateLimit(cmd.key, cmd.maxRequests, cmd.windowMs);
      process.send({ type: 'ACK', id: cmd.id, res });
    } else if (cmd.action === 'HEALTH') {
      process.send({ type: 'ACK', id: cmd.id, health: sharedState.getSharedStateHealth() });
    } else if (cmd.action === 'EXIT') {
      await sharedState.closeSharedState();
      process.exit(0);
    }
  });
})();
