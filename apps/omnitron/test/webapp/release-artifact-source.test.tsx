// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { ArtifactSourceReading } from '../../src/shared/dto/releases.js';
import { ReleaseArtifactSource } from '../../webapp/src/components/release-artifact-source.js';
import { ReleaseTestPlan } from '../../webapp/src/components/release-test-plan.js';
const { get, preflight, previewTests } = vi.hoisted(() => ({ get: vi.fn(), preflight: vi.fn(), previewTests: vi.fn() }));
vi.mock('src/netron/client', () => ({ releases: { get, preflight, previewTests }, audit: {} }));
import { releaseApi } from '../../webapp/src/netron/release-wire.js';
import { readGates } from '../../src/shared/release-reading.js';

afterEach(cleanup);
describe('release source details', () => {
  it('accepts only exact preview capabilities and rejects changed source, policy or comparison commits', async () => {
    preflight.mockResolvedValueOnce({ testPreview: 1 }).mockResolvedValueOnce({ testPreview: true });
    expect((await releaseApi.preflight()).testPreview).toBe(1);
    expect((await releaseApi.preflight()).testPreview).toBeUndefined();
    const request = { project: 'sample', forStack: 'test', tests: 'affected' as const, projectCommit: 'c'.repeat(40), testBase: 'a'.repeat(40) };
    const plan = { mode: 'affected', base: request.testBase, selected: ['compile'], omitted: ['site'] };
    const result = { projectCommit: request.projectCommit, shallow: false, workspace: '', stackPolicy: 'declared', testPlan: plan };
    for (const response of [
      { ...result, projectCommit: 'd'.repeat(40) }, { ...result, stackPolicy: 'unscoped' },
      { ...result, requiredProducerGates: ['ok', 'ok'] }, { ...result, requiredProducerGates: ['bad\nname'] },
      { ...result, stackPolicy: 'deferred', requiredProducerGates: ['build'] },
      { ...result, testPlan: { ...plan, base: 'b'.repeat(40) } }, { ...result, testPlan: { ...plan, mode: 'none' } },
      { ...result, testPlan: { ...plan, base: undefined } }, { ...result, testPlan: { ...plan, selected: undefined } },
    ]) {
      previewTests.mockResolvedValueOnce(response);
      await expect(releaseApi.previewTests(request)).rejects.toMatchObject({
        name: 'Error',
        message: 'The controller returned an incomplete or mismatched test preview. Review the selection and try again.',
      });
    }
  });

  it('keeps only advertised test selection and displays the manifest selection separately from test results', async () => {
    preflight.mockResolvedValueOnce({ testSelection: 1 }).mockResolvedValueOnce({ testSelection: true });
    expect((await releaseApi.preflight()).testSelection).toBe(1);
    expect((await releaseApi.preflight()).testSelection).toBeUndefined();
    const testPlan = { mode: 'affected', base: 'a'.repeat(40), changedPackages: ['apps/api'], selected: ['build', 'unit:api'], omitted: ['unit:web'] };
    get.mockResolvedValueOnce({ id: 'release', testPlan });
    const detail = await releaseApi.get('release');
    const { container, rerender } = render(<ReleaseTestPlan plan={detail.testPlan} />);
    expect(container.querySelector('summary')).toHaveTextContent('Affected tests · 1 omitted · 2 selected');
    expect(container).toHaveTextContent(testPlan.base);
    expect(container).toHaveTextContent('Changed packages · apps/api');
    expect(container).toHaveTextContent('Omitted · unit:web');
    expect(container).not.toHaveTextContent('passed');
    rerender(<ReleaseTestPlan request={{ project: 'sample', tests: 'none' }} />);
    expect(container).toHaveTextContent('Requested · Required checks only');
    rerender(<ReleaseTestPlan />);
    expect(container).toBeEmptyDOMElement();
  });
  it('keeps imported project, SDK and manifest visible in an accessible disclosure', () => {
    const source: ArtifactSourceReading = {
      app: 'collector', state: 'recorded', releaseId: 'upstream', producerApp: 'worker',
      project: { repo: 'upstream-project', commit: 'a'.repeat(40) },
      framework: { repo: 'upstream-sdk', commit: 'b'.repeat(40) },
      via: [{ release: 'upstream', app: 'worker', manifestSha256: 'c'.repeat(64) }],
    };
    const { container } = render(<ReleaseArtifactSource source={source} />);
    expect(container.querySelector('summary')).toHaveTextContent('Imported · worker');
    expect(container.querySelector('details')).toHaveTextContent('Project · upstream-project');
    expect(container.querySelector('details')).toHaveTextContent('SDK · upstream-sdk');
    expect(container.querySelector('details')).toHaveTextContent('Manifest · ' + 'c'.repeat(64));
    expect(container.querySelector('details')).toHaveTextContent('Recorded build inputs');
  });
  it('does not show a consumer origin when the daemon cannot resolve application evidence', () => {
    const { rerender } = render(<ReleaseArtifactSource />);
    expect(screen.getByText(/provenance unavailable/)).toBeInTheDocument();
    expect(screen.queryByText('Built in this release')).toBeNull();
    rerender(<ReleaseArtifactSource source={{ app: 'collector', state: 'invalid', reason: 'Pinned manifest changed' }} />);
    expect(screen.getByText('Pinned manifest changed')).toBeInTheDocument();
    expect(screen.queryByText('Built in this release')).toBeNull();
  });
  it('keeps source metadata across the Netron view and marks older replies as unreported', async () => {
    const source = { app: 'collector', state: 'invalid' as const, reason: 'Pinned manifest changed' };
    get.mockResolvedValueOnce({ id: 'release', manifestSha256: 'c'.repeat(64), artifactSources: [source] });
    expect(await releaseApi.get('release')).toMatchObject({ manifestSha256: 'c'.repeat(64), artifactSources: [source] });
    get.mockResolvedValueOnce({ id: 'legacy' });
    expect(await releaseApi.get('legacy')).toMatchObject({ manifestSha256: null, artifactSources: null });
  });
  it('preserves an explicit metadata refusal rather than showing an unfinished build', async () => {
    get.mockResolvedValueOnce({ id: 'unsafe', complete: false, manifestError: 'Repository identity is unsafe' });
    const detail = await releaseApi.get('unsafe');
    expect(detail.manifestError).toBe('Repository identity is unsafe');
    expect(readGates(detail)).toEqual({ text: 'invalid manifest', tone: 'failed' });
    get.mockResolvedValueOnce({ id: 'unfinished', complete: false });
    expect(readGates(await releaseApi.get('unfinished'))).toEqual({ text: 'no manifest', tone: 'none' });
  });
});
