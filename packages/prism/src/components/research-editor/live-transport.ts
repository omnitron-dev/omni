import type { WebSocketClient } from '@omnitron-dev/netron-browser/client/websocket';
import { isAuthError } from '@omnitron-dev/netron-browser/middleware';
import type { ResearchEditTransport } from './collaboration.js';
import type { ResearchLiveSelection, ResearchLivePeer } from './presence.js';

export type ResearchSignal =
  | 'ready'
  | 'changed'
  | 'denied'
  | 'disconnected'
  | 'discussions'
  | 'suggestions'
  | 'notifications'
  | 'workflow'
  | 'overview';

export interface ResearchSubscription {
  select?(selection: ResearchLiveSelection | null): void;
  close(): void;
  reconnect(): void;
}

export interface NetronResearchOptions {
  /** Disable during a rolling upgrade until every writer can serve migrations 005 and 006. */
  review?: boolean;
  /** Disable these extensions on servers predating migrations 007 and 008. */
  workflow?: boolean;
  inbox?: boolean;
  /** Presence is ephemeral and independent from the durable edit RPCs. */
  onSelectionError?: (error: unknown) => void;
  /** If the host authenticates by task, authenticate the peer again after reconnect.
   * Reject with an authorization error on refusal. The host owns the credentials. */
  authorize?: (socket: WebSocketClient) => Promise<void>;
}

/** One transport per authenticated Netron socket. Each document registers a
 * separate subscription. Nothing here owns the socket or its reconnect policy. */
export function createNetronResearchTransport(
  socket: WebSocketClient,
  { authorize, onSelectionError, review = true, workflow = review, inbox = review }: NetronResearchOptions = {}
): ResearchEditTransport {
  let authorized: Promise<void> | undefined;
  let subscriptions = 0;
  const call = (method: string, input: unknown) => socket.invoke('Lumen', method, [input]);
  return {
    getEditableDocument: (docId) => call('getEditableDocument', docId),
    readLiveEdits: (cursor) => call('readLiveEdits', cursor),
    saveLiveEdit: (request) => call('saveLiveEdit', request),
    listLiveRevisions: (cursor) => call('listLiveRevisions', cursor),
    getLiveRevision: (key) => call('getLiveRevision', key),
    restoreLiveRevision: (request) => call('restoreLiveRevision', request),
    listLiveDiscussions: (input) => call('listLiveDiscussions', input),
    getLiveDiscussion: (input) => call('getLiveDiscussion', input),
    writeLiveDiscussion: (input) => call('writeLiveDiscussion', input),
    ...(review && {
      listLiveSuggestions: (input) => call('listLiveSuggestions', input),
      writeLiveSuggestion: (input) => call('writeLiveSuggestion', input),
      listLiveMentionTargets: (input) => call('listLiveMentionTargets', input),
      listLiveNotifications: (input) => call('listLiveNotifications', input),
      markLiveNotificationRead: (input) => call('markLiveNotificationRead', input),
    }),
    ...(workflow && {
      getLiveWorkflow: (input) => call('getLiveWorkflow', input),
      createLiveReviewTemplate: (input) => call('createLiveReviewTemplate', input),
      suggestLiveReviewers: (input) => call('suggestLiveReviewers', input),
      getLiveReviewAnalytics: (input) => call('getLiveReviewAnalytics', input),
      getLiveReviewOverview: (input) => call('getLiveReviewOverview', input),
      watchReviewOverview: (signal) => subscribe('overview', signal),
      listLiveReviewers: (input) => call('listLiveReviewers', input),
      writeLiveWorkflow: (input) => call('writeLiveWorkflow', input),
      listLiveWorkflow: (input) => call('listLiveWorkflow', input),
      getPublishedDocument: (path) => call('getPublishedDocument', path),
    }),
    ...(inbox && {
      listLiveInbox: (input) => call('listLiveInbox', input),
      markLiveInboxRead: (input) => call('markLiveInboxRead', input),
      markLiveInboxReadThrough: (input) => call('markLiveInboxReadThrough', input),
      watchInbox: (signal) => subscribe('inbox', signal),
    }),
    watch: (docId, signal, onPeers) => subscribe('document', signal, { docId, onPeers }),
  };

  function subscribe(
    scope: 'document' | 'inbox' | 'overview',
    signal: (event: ResearchSignal, subscriptionId?: string) => void,
    document?: { docId: string; onPeers?: (peers: readonly ResearchLivePeer[]) => void }
  ): ResearchSubscription {
    const personal = scope !== 'document';
    const [taskName, channel] = {
      document: ['lumen:live-edit', 'LiveEdits'],
      inbox: ['lumen:live-inbox', 'LiveInbox'],
      overview: ['lumen:review-overview', 'LiveReviewOverview'],
    }[scope];
    subscriptions++;
    let current: string | undefined;
    let registered = false;
    let closed = false;
    let stopSelections: (() => void) | undefined;
    let select: ((selection: ResearchLiveSelection | null) => void) | undefined;
    const resetSelections = () => {
      stopSelections?.();
      stopSelections = select = undefined;
    };
    const release = (subscriptionId: string) => {
      if (socket.isConnected()) void call('unsubscribe' + channel, { subscriptionId }).catch(() => undefined);
    };
    const disconnect = () => {
      resetSelections();
      current = undefined;
      registered = false;
      authorized = undefined;
      if (!closed) signal('disconnected');
    };
    const task = (name: unknown, event: unknown) => {
      if (closed || !current || name !== taskName || !event || typeof event !== 'object') return;
      if (!('subscriptionId' in event) || event.subscriptionId !== current || !('type' in event)) return;
      if (
        personal &&
        event.type !== 'closed' &&
        event.type !== (scope === 'inbox' ? 'notifications' : 'overview') &&
        event.type !== 'denied'
      )
        return;
      if (event.type === 'overview') {
        if (scope === 'overview') signal('overview');
      } else if (event.type === 'presence') {
        if ('peers' in event) document?.onPeers?.(event.peers as readonly ResearchLivePeer[]);
      } else if (
        event.type === 'changed' ||
        event.type === 'denied' ||
        event.type === 'discussions' ||
        event.type === 'suggestions' ||
        event.type === 'workflow' ||
        event.type === 'notifications'
      )
        signal(event.type);
      else if (event.type === 'closed') {
        const renew = personal && registered;
        resetSelections();
        current = undefined;
        registered = false;
        signal('disconnected');
        // A server may retire a subscription while its socket stays alive.
        // One replacement per acknowledged subscription, never a timer or
        // a retry loop on a refused registration.
        if (renew && !closed && socket.isConnected()) void open();
      }
    };
    const open = async () => {
      if (closed || current) return;
      const id = (current = crypto.randomUUID());
      let issued = false;
      try {
        await socket.connect();
        if (closed || id !== current) return;
        if (authorize) {
          const admission = (authorized ??= authorize(socket));
          try {
            await admission;
          } catch (error) {
            if (admission === authorized) authorized = undefined;
            throw error;
          }
        }
        if (closed || id !== current) return;
        issued = true;
        const receipt = await call('subscribe' + channel, {
          ...(document && { docId: document.docId }),
          subscriptionId: id,
        });
        if (closed || id !== current) {
          release(id);
          return;
        }
        if (receipt?.subscriptionId !== id) throw Error('Invalid subscription acknowledgement');
        registered = true;
        if (personal) {
          if (scope === 'overview') signal('ready', id);
          else signal('ready');
          return;
        }
        const outbound = selectionSender(async (selection) => {
          try {
            const response = await call('updateLiveSelection', { subscriptionId: id, selection });
            if (current !== id || closed || response?.conflict === true) return false;
            if (response?.success !== true) throw Error('Invalid selection acknowledgement');
            return true;
          } catch (error) {
            if (current !== id || closed) return false;
            if (isAuthError(error)) signal('denied');
            else onSelectionError?.(error);
            return false;
          }
        });
        select = outbound.select;
        stopSelections = outbound.close;
        // The catch-up read starts AFTER registration, including on reconnect.
        signal('ready');
      } catch (error) {
        if (issued) release(id);
        if (closed || id !== current) return;
        current = undefined;
        signal(isAuthError(error) ? 'denied' : 'disconnected');
      }
    };
    const reconnect = () => {
      void open();
    };
    // Use the generic task listener. onTask would replace the host's handler.
    socket.on('task', task);
    socket.on('disconnect', disconnect);
    // Host-initiated reconnects (for example an online event) do not emit
    // 'reconnect'. open() still awaits Netron's handshake before subscribing.
    socket.on('connect', reconnect);
    socket.on('reconnect', reconnect);
    reconnect();
    return {
      reconnect,
      ...(personal ? {} : { select: (value: ResearchLiveSelection | null) => select?.(value) }),
      close() {
        if (closed) return;
        closed = true;
        resetSelections();
        socket.off('task', task);
        socket.off('disconnect', disconnect);
        socket.off('connect', reconnect);
        socket.off('reconnect', reconnect);
        if (registered && current) release(current);
        current = undefined;
        // No stale handshake is shared after the last subscriber leaves.
        if (--subscriptions === 0) authorized = undefined;
      },
    };
  }
}
// Leading edge plus at most one trailing selection. Nothing runs while idle.
function selectionSender(send: (selection: ResearchLiveSelection | null) => Promise<boolean>) {
  let active = true;
  let busy = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let prior: ResearchLiveSelection | null | undefined = null;
  let next: ResearchLiveSelection | null | undefined;
  let earliest = 0;
  function drain() {
    if (!active || busy || next === undefined || timer) return;
    const delay = earliest - performance.now();
    if (next && delay > 0) {
      timer = setTimeout(() => {
        timer = undefined;
        drain();
      }, delay);
      return;
    }
    const value = next;
    next = undefined;
    if (
      prior !== undefined &&
      prior?.anchor === value?.anchor &&
      prior?.head === value?.head &&
      prior?.revision === value?.revision &&
      prior?.hash === value?.hash
    )
      return;
    prior = value;
    earliest = performance.now() + 50;
    busy = true;
    void send(value)
      .catch(() => false)
      .then((confirmed) => {
        if (!confirmed) prior = undefined;
      })
      .finally(() => {
        busy = false;
        drain();
      });
  }
  return {
    select(value: ResearchLiveSelection | null) {
      next = value && { anchor: value.anchor, head: value.head, revision: value.revision, hash: value.hash };
      if (!value) {
        clearTimeout(timer);
        timer = undefined;
      }
      drain();
    },
    close() {
      active = false;
      clearTimeout(timer);
      next = undefined;
    },
  };
}
