import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { TestWrapper } from '../../../tests/fixtures/test-utils.js';
import type { ResearchRouteDefinition, ResearchWorkflow } from './workflow.js';
import { RouteBuilderDialog, type RouteDraft } from './route-builder-dialog.js';
import { ResearchRouteBuilder } from './route-builder.js';
import { newRoute, designError, designLabels as l, trimmedRoute } from './route-design.js';
import { branchOf, branchSummary, type ResearchReviewBranch } from './review-branch.js';

const designer = { version: 'a'.repeat(64), scheduling: true, escalations: true, reviewerRoles: ['editor', 'peer'] };
const proof = {
  id: 'a',
  label: 'Proof',
  roles: ['peer'],
  reviewers: 3,
  quorum: 2,
  dueInMs: 60000,
  remindBeforeMs: 2000,
  escalateAfterMs: 0,
};
const route = { id: 'paper', label: 'Paper', stages: [proof, { id: 'b', label: 'Style', roles: ['editor'] }] };
afterEach(cleanup);
function mounted() {
  let latest: ResearchRouteDefinition = route;
  function Builder() {
    const [value, update] = useState<ResearchRouteDefinition>(route);
    return (
      <ResearchRouteBuilder
        value={value}
        designer={designer}
        onChange={(next) => {
          latest = next;
          update(next);
        }}
      />
    );
  }
  render(<Builder />, { wrapper: TestWrapper });
  return () => latest;
}
it('moves a stage by keyboard, preserves its deadlines and keeps focus on the same stage', async () => {
  const latest = mounted();
  const row = screen.getByRole('button', { name: /Proof/ });
  fireEvent.keyDown(row, { altKey: true, key: 'ArrowDown' });
  await waitFor(() => expect(document.activeElement).toBe(row));
  expect(latest().stages.map((s) => s.id)).toEqual(['b', 'a']);
  expect(latest().stages[1]).toEqual(proof);
  fireEvent.click(screen.getByRole('button', { name: l.removeStage }));
  expect(latest().stages.map((s) => s.id)).toEqual(['b']);
  expect(screen.queryByRole('button', { name: l.removeStage })).toBeNull();
});
it('preserves paths independently, validates the hidden path and confirms its removal', () => {
  const latest = mounted();
  const button = (name: string) => screen.getByRole('button', { name });
  fireEvent.click(button('+ ' + l.addBranch));
  expect(designError(latest(), designer)).toBe(l.invalidName);
  expect(screen.getByRole('alert').textContent).toBe(l.invalidAlternate);
  fireEvent.click(button('Otherwise (1)'));
  fireEvent.change(screen.getByLabelText(l.nameStage), { target: { value: 'Correction' } });
  fireEvent.change(screen.getByLabelText(l.metric), { target: { value: 'tableCount' } });
  fireEvent.change(screen.getByLabelText(l.atLeast), { target: { value: '0' } });
  expect(designError(latest(), designer)).toBe(l.invalidCondition);
  fireEvent.change(screen.getByLabelText(l.atLeast), { target: { value: '4' } });
  fireEvent.click(button('If matched (2)'));
  expect(latest().stages).toEqual(route.stages);
  expect(latest().branch).toMatchObject({
    when: { metric: 'tableCount', atLeast: 4 },
    otherwise: [{ label: 'Correction' }],
  });
  expect(designError(latest(), designer)).toBeUndefined();
  fireEvent.click(button(l.removeCondition));
  fireEvent.click(button(l.keepBoth));
  expect(latest().branch).toBeDefined();
  fireEvent.click(button(l.removeCondition));
  fireEvent.click(button(l.removeCondition));
  expect(latest()).toEqual(route);
});
it('edits and removes nested paths independently and goes straight to a hidden invalid leaf', () => {
  const latest = mounted();
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  const pick = (level: number, name: string) =>
    fireEvent.click(within(screen.getByRole('group', { name: l.conditionLevel(level) })).getByRole('button', { name }));
  const change = (value: string) => fireEvent.change(screen.getByLabelText(l.nameStage), { target: { value } });
  click('+ ' + l.addBranch);
  click(l.showUnfinished);
  change('Short article');
  click('+ ' + l.splitPath);
  pick(2, 'Otherwise (1)');
  change('  Short article without tables  ');
  click('+ ' + l.splitPath);
  expect(screen.queryByText('+ ' + l.splitPath)).toBeNull();
  pick(1, 'If matched (2)');
  change('New proof');
  click(l.showUnfinished);
  change('Brief');
  expect(designError(latest(), designer)).toBeUndefined();
  const saved = trimmedRoute(latest());
  expect(saved.stages[0]).toMatchObject({ ...proof, label: 'New proof' });
  expect(saved.branch!.otherwise[0]!.label).toBe('Short article');
  expect(saved.branch!.otherwiseBranch).toMatchObject({
    otherwise: [{ label: 'Short article without tables' }],
    otherwiseBranch: { when: { metric: 'sourceLength' }, otherwise: [{ label: 'Brief' }] },
  });
  click(l.removeCondition);
  click(l.removeCondition);
  expect(latest().branch!.otherwiseBranch!.otherwiseBranch).toBeUndefined();
  expect(latest().branch!.otherwiseBranch!.otherwise[0]!.label.trim()).toBe('Short article without tables');
});

it('bounds each decision trace and rejects contradictory measurements and reused identifiers', () => {
  const when = { metric: 'formulaCount' as const, atLeast: 1 };
  const step = { when, actual: 2, selected: 'primary' as const };
  const second = { ...step, when: { ...when, atLeast: 4 }, selected: 'otherwise' as const };
  const trace = branchOf({ ...step, next: second })!;
  expect(branchSummary(trace, l)).toBe('Formulas 2 ≥ 1 · If matched → Formulas 2 < 4 · Otherwise');
  expect(Object.isFrozen(trace.next?.when)).toBe(true);
  expect(() => branchOf({ ...step, next: { ...second, actual: 1 } })).toThrow();
  expect(() => branchOf({ ...step, next: { ...step, next: { ...step, next: step } } })).toThrow();
  const root: ResearchReviewBranch = {
    when,
    otherwise: [{ ...proof, id: 'outer' }],
    matchedBranch: { when, otherwise: [proof] },
  };
  expect(designError({ ...route, branch: root }, designer)).toBe(l.invalidName);
  const deep = { ...root, otherwiseBranch: { ...root, otherwiseBranch: root } };
  expect(designError({ ...route, branch: deep }, designer)).toBe(l.conditionLimit);
});

it('edits the grace period and removes both timers when a deadline is disabled', () => {
  const latest = mounted();
  fireEvent.click(screen.getByRole('button', { name: l.delayed }));
  const delay = screen.getByRole('spinbutton', { name: l.escalationDelay });
  fireEvent.change(delay, { target: { value: '3' } });
  expect(latest().stages[0]?.escalateAfterMs).toBe(10800000);
  fireEvent.click(screen.getByRole('checkbox', { name: l.addDeadline }));
  const stage = latest().stages[0]!;
  for (const key of ['dueInMs', 'remindBeforeMs', 'escalateAfterMs']) expect(stage).not.toHaveProperty(key);
  expect(designError(latest(), designer)).toBeUndefined();
});
it('guards role changes, duplicate titles, total capacity and escalation limits in controlled use', () => {
  expect(designError(newRoute(designer), designer)).toBe(l.invalidName);
  expect(designError(route, designer)).toBeUndefined();
  expect(designError(route, designer, [' PAPER '])).toBe(l.invalidName);
  expect(designError(route, { ...designer, full: true })).toBe(l.catalogueFull);
  expect(designError(route, { ...designer, reviewerRoles: ['editor'] })).toBe(l.invalidPool);
  expect(designError(route, { ...designer, escalations: false })).toBe(l.invalidDeadline);
  expect(designError({ ...route, stages: [{ ...proof, quorum: 4 }] }, designer)).toBe(l.invalidSeats);
  expect(designError({ ...route, stages: [{ ...proof, escalateAfterMs: -1 }] }, designer)).toBe(l.invalidDeadline);
  const many = Array.from({ length: 6 }, (_, i) => ({ ...proof, id: 's' + i, label: 'Name ' + i }));
  expect(designError({ ...route, stages: many }, designer)).toBe(l.invalidSeats);
});

function openDesigner() {
  const createTemplate = vi.fn<ResearchWorkflow['createTemplate']>();
  const saved = vi.fn();
  function Host({ version }: { version: string }) {
    const [draft, change] = useState<RouteDraft | undefined>({ value: route, version: designer.version });
    return (
      draft && (
        <RouteBuilderDialog
          open
          disabled={false}
          flow={{ designer: { ...designer, version } }}
          api={{ createTemplate }}
          draft={draft}
          change={change}
          saved={saved}
          close={() => change(undefined)}
          labels={l}
        />
      )
    );
  }
  const view = render(<Host version={designer.version} />, { wrapper: TestWrapper });
  return { createTemplate, saved, refresh: () => view.rerender(<Host version={'b'.repeat(64)} />) };
}

it('freezes an unconfirmed template and retries the original request even if a newer list arrives', async () => {
  const { createTemplate, saved, refresh } = openDesigner();
  createTemplate
    .mockRejectedValueOnce(new Error('Lost response'))
    .mockResolvedValueOnce({ success: true, templateId: route.id });
  fireEvent.click(screen.getByRole('button', { name: l.saveRoute }));
  await screen.findByText(l.unknownSave);
  refresh();
  expect(screen.getByLabelText(l.nameRoute).matches(':disabled')).toBe(true);
  fireEvent.change(screen.getByLabelText(l.nameRoute), { target: { value: 'Changed' } });
  expect(saved).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: l.retryRoute }));
  await waitFor(() => expect(saved).toHaveBeenCalledWith(route.id));
  expect(createTemplate.mock.calls).toEqual([
    [designer.version, route],
    [designer.version, route],
  ]);
});

it('keeps the local design on conflict and requires explicit review before using the new catalogue version', async () => {
  const { createTemplate, saved, refresh } = openDesigner();
  createTemplate
    .mockResolvedValueOnce({ success: false, conflict: true })
    .mockResolvedValueOnce({ success: true, templateId: route.id });
  fireEvent.click(screen.getByRole('button', { name: l.saveRoute }));
  await screen.findByText(l.templateConflict);
  refresh();
  expect(screen.queryByRole('button', { name: l.saveRoute })).toBeNull();
  expect(saved).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: l.checkRoutes }));
  expect(createTemplate).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: l.saveRoute }));
  await waitFor(() => expect(saved).toHaveBeenCalledWith(route.id));
  expect(createTemplate.mock.calls).toEqual([
    [designer.version, route],
    ['b'.repeat(64), route],
  ]);
});
