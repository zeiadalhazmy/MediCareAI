import { describe, expect, it } from 'vitest';
import type { Reading } from '../types/api';
import { formatMetricValue, formatObjectDetected } from '../utils/format';
import { assessReading } from '../utils/reliability';

const baseReading: Reading = {
  id: '11111111-1111-1111-1111-111111111111',
  deviceId: 'esp32-sim-1',
  receivedAtUtc: '2026-12-19T00:00:00Z',
  temperatureC: 36.8,
  heartRateBpm: 76,
  spo2Percent: 98,
  objectDetected: true,
  source: 'simulation',
  sessionId: '22222222-2222-2222-2222-222222222222',
};

describe('format utilities', () => {
  it('strictly distinguishes numeric 0 from null/undefined', () => {
    expect(formatMetricValue(0, 'نبضة/دقيقة')).toBe('0 نبضة/دقيقة');
    expect(formatMetricValue(0, '°C', 1)).toBe('0.0 °C');
    expect(formatMetricValue(null, '°C', 1)).toBe('غير متاح');
    expect(formatMetricValue(undefined, '%')).toBe('غير متاح');
  });

  it('formats object detection states clearly in Arabic', () => {
    expect(formatObjectDetected(true)).toBe('تم رصد جسم');
    expect(formatObjectDetected(false)).toBe('لا يوجد جسم');
    expect(formatObjectDetected(null)).toBe('غير متاح');
  });
});

describe('assessReading', () => {
  const now = new Date('2026-12-19T00:01:00Z').getTime();

  it('reports none when reading is absent', () => {
    const res = assessReading(null, now);
    expect(res.reliability).toBe('none');
    expect(res.missingFields).toHaveLength(4);
  });

  it('reports partial when a field is null', () => {
    const res = assessReading({ ...baseReading, spo2Percent: null }, now);
    expect(res.reliability).toBe('partial');
    expect(res.missingFields).toEqual(['spo2Percent']);
    expect(res.unreliableFields).toEqual([]);
  });

  it('flags vitals as unreliable when objectDetected is false', () => {
    const res = assessReading({ ...baseReading, objectDetected: false }, now);
    expect(res.reliability).toBe('unreliable');
    expect(res.unreliableFields).toEqual(['temperatureC', 'heartRateBpm', 'spo2Percent']);
  });

  it('flags implausible sensor artifacts as unreliable', () => {
    const res = assessReading({ ...baseReading, heartRateBpm: 0, temperatureC: 12 }, now);
    expect(res.reliability).toBe('unreliable');
    expect(res.unreliableFields).toContain('heartRateBpm');
    expect(res.unreliableFields).toContain('temperatureC');
  });

  it('flags stale readings beyond threshold', () => {
    const tenMinutesLater = new Date('2026-12-19T00:10:00Z').getTime();
    const res = assessReading(baseReading, tenMinutesLater);
    expect(res.isStale).toBe(true);
    expect(res.reliability).toBe('unreliable');
  });

  it('returns simulation_ok for complete plausible fresh readings', () => {
    const res = assessReading(baseReading, now);
    expect(res.reliability).toBe('simulation_ok');
    expect(res.isStale).toBe(false);
  });
});
