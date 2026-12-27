/** One initial firing list. An authorized inbox event, reconnect, or explicit
 * refresh reads the current projection before any desktop or sound signal. */

import { useEffect, useRef } from 'react';

import type { ActiveAlert } from '@omnitron-dev/omnitron/dto/services';
import { alerts } from 'src/netron/client';
import { useInboxResource } from './use-inbox-resource';
import { alertsToAnnounce, readAlertNotifySettings } from 'src/utils/alert-notify-settings';

/** A short tone, made here: no sound file travels with the console. */
function tone(): void {
  try {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.15, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.4);
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.4);
    osc.onended = () => void ctx.close();
  } catch {
    // No audio in this browser, or not yet allowed — the notification stands alone.
  }
}

interface AlertReading {
  items: ActiveAlert[];
  baseline: ReadonlySet<string>;
}

export function useAlertNotifications(readerId: string | null, shared = false) {
  const seen = useRef<Set<string> | null>(null);
  const resource = useInboxResource<AlertReading>('alert', readerId, shared, async previous => {
    const items = shared && readerId
      ? await alerts.getActiveAlerts({ inboxFor: readerId })
      : await alerts.getActiveAlerts();
    if (shared && items.some(item => typeof item.inboxRead !== 'boolean')) throw Error('Missing alert read state');
    return { items, baseline: previous?.baseline ?? new Set(items.map(item => item.id)) };
  });

  const data = resource.data?.items;
  useEffect(() => {
    if (!data) seen.current = null;
  }, [readerId, data]);

  useEffect(() => {
    if (readerId === null || !data) return;
    // The first reading is what was already firing: known, not news.
    if (seen.current === null) {
      seen.current = new Set(data.map((a) => a.id));
      return;
    }
    const settings = readAlertNotifySettings();
    const news = alertsToAnnounce(seen.current, data, settings.minSeverity);
    if (news.length === 0) return;

    if (settings.desktop && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      for (const a of news) {
        new Notification(`${a.severity.toUpperCase()} · ${a.ruleName}`, {
          body: a.node ? `${a.message} — ${a.node}` : a.message,
          tag: a.id,
        });
      }
    }
    if (settings.sound) tone();
  }, [readerId, data]);
  return resource;
}
