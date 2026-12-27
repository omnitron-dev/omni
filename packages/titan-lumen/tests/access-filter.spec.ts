import { describe, it, expect } from 'vitest';
import { AccessFilterService } from '../src/access/access-filter.service.js';

describe('AccessFilterService', () => {
  const service = new AccessFilterService();

  it('respects dynamic host projection rules on every poll', () => {
    class HostProjection extends AccessFilterService {
      open = true;
      override projectContent(source: string, roles: string[]) {
        return super.projectContent(source, roles, this.open ? 'public' : 'restricted');
      }
    }
    const host = new HostProjection();
    expect(host.canReadEntireDocument('same', ['admin'])).toBe(true);
    host.open = false;
    expect(host.canReadEntireDocument('same', ['admin'])).toBe(false);
  });

  it('rechecks every declaration and current grants after a whole-document read', () => {
    const grants = { staff: ['docs.read.internal', 'docs.read.confidential'] };
    const filter = new AccessFilterService({ grants });
    const source = '---\naccess: internal\n---\n# Shared\n\n:::note{access="confidential"}\nRestricted\n:::';
    expect(filter.canReadEntireDocument(source, ['staff'])).toBe(true);
    expect(filter.canReadEntireDocument(source, ['anonymous'])).toBe(false);
    grants.staff = ['docs.read.internal'];
    expect(filter.canReadEntireDocument(source, ['staff'])).toBe(false);
    grants.staff = ['docs.read.confidential'];
    expect(filter.canReadEntireDocument(source, ['staff'])).toBe(false);
    grants.staff.push('docs.read.internal');
    expect(filter.canReadEntireDocument(source, ['staff'])).toBe(true);
    expect(filter.canReadEntireDocument(source, ['staff'], 'unknown')).toBe(false);
    expect(filter.canReadEntireDocument(source.replace('confidential', 'unknown'), ['staff'])).toBe(false);
  });

  it('agrees with the full projection for every role regardless of which reader arrived first', () => {
    for (const source of [
      'Public', '---\naccess: internal\n---\n# Notes', '# Scope\n\n:::note{access="confidential"}\nHidden\n:::',
      '---\naccess: top-secret\n---\nDenied', '<div data-access="internal">Shared</div>',
    ]) {
      for (const role of ['anonymous', 'admin', 'staff', 'anonymous', 'admin']) {
        for (const explicit of [undefined, 'internal', 'confidential', 'unknown']) {
          const result = service.projectContent(source, [role], explicit);
          expect(service.canReadEntireDocument(source, [role], explicit)).toBe(result.allowed && !result.strippedAny);
        }
      }
    }
  });

  it('allows public access unconditionally', () => {
    expect(service.isAllowed([], 'public')).toBe(true);
    expect(service.isAllowed(['anonymous'], 'public')).toBe(true);
    expect(service.isAllowed(['anonymous'], undefined)).toBe(true);
  });

  it('restricts internal access to staff and admin', () => {
    expect(service.isAllowed(['anonymous'], 'internal')).toBe(false);
    expect(service.isAllowed(['staff'], 'internal')).toBe(true);
    expect(service.isAllowed(['admin'], 'internal')).toBe(true);
  });

  it('restricts confidential access to security_officer and admin', () => {
    expect(service.isAllowed(['anonymous'], 'confidential')).toBe(false);
    expect(service.isAllowed(['staff'], 'confidential')).toBe(false);
    expect(service.isAllowed(['security_officer'], 'confidential')).toBe(true);
    expect(service.isAllowed(['admin'], 'confidential')).toBe(true);
  });

  it('denies unknown or non-standard clearance levels by default', () => {
    expect(service.isAllowed(['admin'], 'top-secret-clearance')).toBe(false);
    expect(service.isAllowed(['anonymous'], 'unknown')).toBe(false);
  });

  it('filters sections based on caller role', () => {
    const sections = [
      { id: '1', access: 'public', title: 'Open' },
      { id: '2', access: 'internal', title: 'Staff only' },
      { id: '3', access: 'confidential', title: 'Admin only' },
    ];

    expect(service.filterSections(sections, ['anonymous']).map((s) => s.id)).toEqual(['1']);
    expect(service.filterSections(sections, ['staff']).map((s) => s.id)).toEqual(['1', '2']);
    expect(service.filterSections(sections, ['admin']).map((s) => s.id)).toEqual(['1', '2', '3']);
  });
});
