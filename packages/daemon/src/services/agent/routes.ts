import type { CliCommands } from "../../cli/catalog.js";
import { agentMethods, rpcError } from "@unimux/daemon-protocol";
import { RpcError } from "../../errors.js";
import { route, notification, type Handler, type RpcClient, type SendNotification } from "../../transport/rpc.js";
import type { ProviderRegistry } from "./providers/registry.js";
import { ClientInspections, ConnectionInspections } from "./sessions/connections.js";
import type { SessionManager } from "./sessions/manager.js";
import type { AttachmentUpload } from "./sessions/attachments.js";
import type { MediaAccess } from "./media/media.js";

export function createAgentRoutes(manager: SessionManager, registry: ProviderRegistry, media: MediaAccess, cli: CliCommands) {
  const inspections = new ConnectionInspections(manager);
  const subscribers = new Map<string, Set<SendNotification>>();
  const unlisten = manager.listen(event => {
    const clients = subscribers.get(event.sessionId);
    if (!clients) return;
    const message = notification("session.event", event);
    for (const send of clients) send(message);
  });

  function connect(send: SendNotification, httpOrigin: string): RpcClient {
    const stopAuth = registry.onAuth((provider, state) => {
      send(notification("provider.auth.changed", { provider, state }));
    });
    const connections = new ClientInspections(inspections, handle => send(notification("connections.changed", { handle })));
    const quotaWatches = new Map<string, () => void>();
    const telemetryWatches = new Map<string, () => void>();
    const subscribed = new Set<string>();
    const removeSubscription = (sessionId: string) => {
      subscribed.delete(sessionId);
      const clients = subscribers.get(sessionId);
      clients?.delete(send);
      if (clients?.size === 0) subscribers.delete(sessionId);
    };
    // One disk-backed writer per connection; no user-defined temp paths.
    let upload: { id: string; name: string; mimeType: string; size: number; writer: Promise<AttachmentUpload> } | undefined;
    const abortUpload = async () => {
      const current = upload;
      upload = undefined;
      if (current) await (await current.writer).abort();
    };
    const handlers: Record<keyof typeof agentMethods, Handler> = {
      "html.preview.url": route(agentMethods["html.preview.url"], () => ({ url: httpOrigin + "/html-preview" })),
      "providers.list": route(agentMethods["providers.list"], () => registry.list()),
      "provider.usage.refresh": route(agentMethods["provider.usage.refresh"], ({provider}) => registry.usage(provider).refresh()),
      "provider.usage.reset": route(agentMethods["provider.usage.reset"], ({provider,offer}) => registry.usage(provider).reset(offer)),
      "provider.usage.watch": route(agentMethods["provider.usage.watch"], ({ provider, enabled }) => {
        const usage = registry.usage(provider);
        if (!enabled) {
          quotaWatches.get(provider)?.();
          quotaWatches.delete(provider);
        } else if (!quotaWatches.has(provider)) {
          quotaWatches.set(provider, usage.watch((windows, details) =>
            send(notification("provider.usage.changed", { provider, windows, ...details }))));
        }
      }),
      "provider.titleModel": route(agentMethods["provider.titleModel"], ({ provider, model }) => manager.titles.settings(provider, model)),
      "provider.details": route(agentMethods["provider.details"], ({ provider, cwd }) => registry.details(provider, cwd)),
      "session.background.list": route(agentMethods["session.background.list"], ({ sessionId }) => {
        cli.require("tasks", sessionId);
        return manager.backgroundTasks(sessionId);
      }),
      "session.background.await": route(agentMethods["session.background.await"], ({ sessionId, workId, waiting }) => {
        cli.require(waiting ? "tasks wait" : "tasks unwait", sessionId);
        return manager.awaitBackground(sessionId, workId, waiting);
      }),
      "session.background.stop": route(agentMethods["session.background.stop"], ({sessionId,workId}) => manager.stopBackgroundWork(sessionId,workId)),
      "session.telemetry.watch": route(agentMethods["session.telemetry.watch"], ({ sessionId, enabled }) => {
        telemetryWatches.get(sessionId)?.();
        telemetryWatches.delete(sessionId);
        if (!enabled) return null;
        const { state, stop } = manager.watchTelemetry(sessionId, state => send(notification("session.telemetry.changed", { sessionId, state })));
        telemetryWatches.set(sessionId, stop);
        return state;
      }),
      "connections.open": route(agentMethods["connections.open"], scope => connections.open(scope)),
      "connections.read": route(agentMethods["connections.read"], p => connections.get(p.handle).read(p.refresh)),
      "connections.action": route(agentMethods["connections.action"], p => connections.get(p.handle).act(p.connectionId, p.action)),
      "connections.close": route(agentMethods["connections.close"], p => { connections.close(p.handle); return null; }),
      "session.configure": route(agentMethods["session.configure"], ({ sessionId, settings }) => manager.configure(sessionId, settings)),
      "provider.auth": route(agentMethods["provider.auth"], ({ provider, ...input }) => registry.auth(provider, input)),
      "provider.commands": route(agentMethods["provider.commands"], (scope) => manager.commands(scope)),
      "sessions.list": route(agentMethods["sessions.list"], (params) => manager.list(params)),
      "session.create": route(agentMethods["session.create"], (params) => manager.create(params)),
      "session.subscribe": route(agentMethods["session.subscribe"], ({ sessionId }) => {
        const snapshot = manager.snapshot(sessionId);
        const clients = subscribers.get(sessionId) ?? new Set<SendNotification>();
        clients.add(send);
        subscribers.set(sessionId, clients);
        subscribed.add(sessionId);
        return snapshot;
      }),
      "session.unsubscribe": route(agentMethods["session.unsubscribe"], ({ sessionId }) => removeSubscription(sessionId)),
      "session.history": route(agentMethods["session.history"], ({ sessionId, ...query }) =>
        manager.history(sessionId, query)),
      "attachment.stage": route(agentMethods["attachment.stage"], ({ path }) => manager.stageAttachment(path)),
      "attachment.url": route(agentMethods["attachment.url"], async ({ sessionId, file }) => {
        const attachment = await manager.authorizeAttachment(file, sessionId);
        return { url: media.url(httpOrigin, {attachment}) };
      }),
      "session.file.url": route(agentMethods["session.file.url"], ({sessionId, source}) => {
        return media.referencedFileUrl(httpOrigin, manager.sessionDirectory(sessionId), source);
      }),
      "session.item.text": route(agentMethods["session.item.text"], ({sessionId,itemId,revision,offset}) => manager.readStreamingText(sessionId,itemId,revision,offset)),
      "session.item.read": route(agentMethods["session.item.read"], ({sessionId,itemId,revision,offset}) => manager.readItem(sessionId,itemId,revision,offset)),
      "attachment.upload.abort": route(agentMethods["attachment.upload.abort"], async ({ uploadId }) => { if (upload?.id === uploadId) await abortUpload(); }),
      "attachment.upload": route(agentMethods["attachment.upload"], async ({ uploadId, name, mimeType, size, offset, data }) => {
        const bytes = Buffer.from(data, "base64");
        if ((!bytes.length && size !== 0) || bytes.length > 128 * 1024 || bytes.toString("base64") !== data) throw new RpcError(rpcError.invalidParams, "Invalid attachment chunk");
        if (offset === 0) {
          if (upload) throw new RpcError(rpcError.conflict, "Another attachment is being uploaded");
          upload = { id: uploadId, name, mimeType, size, writer: manager.beginAttachment(name, mimeType, size) };
        }
        const current = upload;
        if (!current || current.id !== uploadId || current.name !== name || current.mimeType !== mimeType || current.size !== size)
          throw new RpcError(rpcError.conflict, "Attachment upload is out of sequence");
        let writer: AttachmentUpload | undefined;
        try {
          writer = await current.writer;
          const result = await writer.append(bytes, offset);
          if (result && upload === current) upload = undefined;
          return result;
        } catch (error) {
          // A conflicting chunk must not cancel a legitimate writer. A failed
          // writer, however, no longer owns the upload slot.
          if (upload === current && !writer?.active) upload = undefined;
          throw error;
        }
      }),
      "session.send": route(agentMethods["session.send"], ({ sessionId, clientMessageId, text, literal, attachments, delivery, expectedTurnId }) =>
        manager.send(sessionId, clientMessageId, text, literal, attachments, delivery, expectedTurnId)),
      "session.command": route(agentMethods["session.command"], ({ sessionId, clientMessageId, commandId, text, delivery, attachments }) =>
        manager.command(sessionId, clientMessageId, commandId, text, delivery, attachments)),
      "session.queue.remove": route(agentMethods["session.queue.remove"], ({ sessionId, clientMessageId }) => manager.removeQueued(sessionId, clientMessageId)),
      "session.queue.withdraw": route(agentMethods["session.queue.withdraw"], p => manager.withdrawQueued(p.sessionId, p.clientMessageId, p.withdrawalId)),
      "session.queue.steer": route(agentMethods["session.queue.steer"], p => manager.steerQueued(p.sessionId, p.clientMessageId, p.expectedTurnId)),
      "session.queue.start": route(agentMethods["session.queue.start"], ({ sessionId }) => manager.startQueued(sessionId)),
      "session.interrupt": route(agentMethods["session.interrupt"], ({ sessionId, turnId }) =>
        manager.interrupt(sessionId, turnId)),
      "session.respond": route(agentMethods["session.respond"], ({ sessionId, requestId, response }) =>
        manager.respond(sessionId, requestId, response)),
      "session.close": route(agentMethods["session.close"], ({ sessionId }) => manager.close(sessionId)),
      "session.reopen": route(agentMethods["session.reopen"], ({ sessionId }) => manager.reopen(sessionId)),
    };

    function close() {
      connections.dispose();
      void abortUpload().catch(() => {});
      stopAuth();
      for (const stop of quotaWatches.values()) stop();
      for (const stop of telemetryWatches.values()) stop();
      for (const sessionId of subscribed) removeSubscription(sessionId);
    }
    return { handlers, close };
  }

  return {
    connect,
    async close() {
      unlisten();
      await inspections.shutdown();
    },
  };
}
