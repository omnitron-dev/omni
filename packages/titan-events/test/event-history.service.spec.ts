/**
 * Tests for EventHistoryService
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import 'reflect-metadata';
import { EnhancedEventEmitter } from '@omnitron-dev/eventemitter';
import { EventHistoryService } from '../src/event-history.service';

describe('EventHistoryService', () => {
  let historyService: EventHistoryService;
  let mockEmitter: any;

  beforeEach(() => {
    mockEmitter = {
      emit: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
      once: vi.fn(),
      removeAllListeners: vi.fn(),
      listeners: vi.fn().mockReturnValue([]),
      eventNames: vi.fn().mockReturnValue([]),
      enableHistory: vi.fn(),
      isHistoryMetadataOnly: vi.fn().mockReturnValue(false),
      disableHistory: vi.fn(),
      getHistory: vi.fn().mockReturnValue([]),
      clearHistory: vi.fn(),
    };

    historyService = new EventHistoryService(mockEmitter);
  });

  it('preserves metadata-only policy across recording restarts, imports and both replay paths', async () => {
    const emitter = new EnhancedEventEmitter();
    const service = new EventHistoryService(emitter);
    const input = { event: 'item', timestamp: 12, data: 'private', metadata: { id: 'id', userId: 'private' } };
    const consume = vi.fn();
    emitter.on('item', consume);
    service.startRecording();
    service.record(input);
    emitter.enableHistory({ metadataOnly: true });
    service.stopRecording();
    service.startRecording({ metadataOnly: false });
    service.record(input);
    expect(service.getHistorySync('item')).toHaveLength(2);
    expect(JSON.stringify(service.getHistorySync())).not.toContain('private');
    expect(emitter.isHistoryMetadataOnly()).toBe(true);
    await service.importHistory(JSON.stringify([input]));
    for (const format of ['json', 'csv'] as const) {
      const output = await service.exportHistory(format);
      expect(output).not.toContain('private');
      const destination = new EnhancedEventEmitter().enableHistory();
      const reader = new EventHistoryService(destination);
      destination.on('item', consume);
      await reader.importHistory(output, format);
      expect(await reader.getFilteredHistory()).toMatchObject([{ metadataOnly: true, metadata: { id: 'id' } }]);
      await expect(reader.replay()).rejects.toThrow('metadata-only');
      await expect(destination.replay()).rejects.toThrow('metadata-only');
    }
    expect(consume).not.toHaveBeenCalled();
  });

  afterEach(() => {
    if (historyService && typeof historyService.onDestroy === 'function') {
      historyService.onDestroy();
    }
  });

  it('should record event history', () => {
    // Enable recording first
    historyService.startRecording();

    historyService.record({
      event: 'test.event',
      data: { test: true },
      timestamp: Date.now(),
    });

    const history = historyService.getHistorySync('test.event');
    expect(history).toHaveLength(1);
    expect(history[0].event).toBe('test.event');
  });

  it('should limit history size', () => {
    // Enable recording first
    historyService.startRecording();
    historyService.setMaxHistory(3);

    for (let i = 0; i < 5; i++) {
      historyService.record({
        event: 'limited.event',
        data: { id: i },
        timestamp: Date.now(),
      });
    }

    const history = historyService.getHistorySync('limited.event');
    expect(history).toHaveLength(3);
    expect(history[0].data.id).toBe(2);
  });

  it('should clear history', () => {
    // Enable recording first
    historyService.startRecording();

    historyService.record({
      event: 'clear.event',
      data: {},
      timestamp: Date.now(),
    });

    // Use the correct method name for clearing history
    historyService.clear('clear.event');
    const history = historyService.getHistorySync('clear.event');
    expect(history).toHaveLength(0);
  });

  it('should get statistics', () => {
    // Enable recording first
    historyService.startRecording();

    historyService.record({ event: 'stats.event', data: {}, timestamp: Date.now() });
    historyService.record({ event: 'stats.event', data: {}, timestamp: Date.now() });
    historyService.record({ event: 'other.event', data: {}, timestamp: Date.now() });

    const stats = historyService.getStatisticsSync();
    expect(stats['stats.event']).toBe(2);
    expect(stats['other.event']).toBe(1);
  });
});
