import { StrictMode, useReducer } from 'react';
import { renderToString } from 'react-dom/server';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MultiBackendClient } from '@omnitron-dev/netron-browser';
import { MultiBackendProvider, useSensitiveQuery } from '../src/index.js';

let client: MultiBackendClient;
let visible: boolean;
const reads: { signal: AbortSignal; resolve: (value: string) => void }[] = [];

beforeEach(() => {
  reads.length = 0;
  visible = true;
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => !visible);
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visible ? 'visible' : 'hidden');
  client = new MultiBackendClient({ baseUrl: 'https://example.invalid', backends: { site: { path: '/' } } });
});

afterEach(async () => {
  cleanup();
  await client.destroy();
  vi.restoreAllMocks();
});

function Reader({ strict, visitKey }: { strict: boolean; visitKey?: string }) {
  const result = useSensitiveQuery<string>({
    queryKey: ['seat'],
    visitKey,
    ...(strict ? { clearOnWindowBlur: true } : {}),
    staleTime: Infinity,
    queryFn: ({ signal }) => new Promise(resolve => reads.push({ signal, resolve })),
  });
  return <output>{result.data ?? '-'}</output>;
}

function mount(strict = true) {
  return render(
    <StrictMode>
      <MultiBackendProvider client={client} autoConnect={false}>
        <Reader strict={strict} />
        <Reader strict={strict} />
      </MultiBackendProvider>
    </StrictMode>
  ).container;
}

function focusWindow(focused: boolean) {
  vi.mocked(document.hasFocus).mockReturnValue(focused);
  window.dispatchEvent(new Event(focused ? 'focus' : 'blur'));
}

function visibility(show: boolean) {
  visible = show;
  document.dispatchEvent(new Event('visibilitychange'));
}

function pageShow() {
  window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
}

it('clears both readers before blur returns and reads once per focused lifetime', async () => {
  const dom = mount();
  expect(reads).toHaveLength(1);
  await act(async () => { reads[0]!.resolve('old'); });
  expect(dom.textContent).toBe('oldold');
  act(() => {
    focusWindow(false);
    expect(dom.textContent).toBe('--');
  });
  await act(async () => { focusWindow(true); });
  expect(reads).toHaveLength(2);
  expect(dom.textContent).toBe('--');
  await act(async () => { reads[1]!.resolve('new'); });
  await act(async () => { pageShow(); visibility(true); focusWindow(true); });
  expect(dom.textContent).toBe('newnew');
  expect(reads).toHaveLength(2);
});

it.each(['focus', 'visibility'])('requires both visibility and focus when %s returns first', async (first) => {
  const dom = mount();
  act(() => {
    focusWindow(false);
    expect(reads[0]!.signal.aborted).toBe(true);
    visibility(false);
  });
  await act(async () => {
    if (first === 'focus') focusWindow(true);
    else visibility(true);
    pageShow();
  });
  expect(reads).toHaveLength(1);
  await act(async () => {
    if (first === 'focus') visibility(true);
    else focusWindow(true);
  });
  expect(reads).toHaveLength(2);
  await act(async () => { reads[1]!.resolve('current'); });
  await act(async () => { reads[0]!.resolve('obsolete'); });
  expect(dom.textContent).toBe('currentcurrent');
});

it('leaves pending reads and rendered results alone on window blur by default', async () => {
  const dom = mount(false);
  act(() => { focusWindow(false); });
  expect(reads[0]!.signal.aborted).toBe(false);
  await act(async () => { reads[0]!.resolve('kept'); });
  await act(async () => { focusWindow(true); focusWindow(false); });
  expect(dom.textContent).toBe('keptkept');
  expect(reads).toHaveLength(1);
});

it('does not read a visible page that starts unfocused until its first focus', async () => {
  vi.mocked(document.hasFocus).mockReturnValue(false);
  const dom = mount();
  await act(async () => { pageShow(); visibility(true); });
  expect(dom.textContent).toBe('--');
  expect(reads).toHaveLength(0);
  await act(async () => { focusWindow(true); });
  expect(reads).toHaveLength(1);
  await act(async () => { reads[0]!.resolve('first'); });
  expect(dom.textContent).toBe('firstfirst');
});

it('checks live focus on resume when the reader did not receive blur', async () => {
  const dom = mount();
  await act(async () => { reads[0]!.resolve('old'); });
  expect(dom.textContent).toBe('oldold');
  act(() => {
    window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
    visibility(false);
    expect(dom.textContent).toBe('--');
  });
  await act(async () => {
    visibility(true);
    // An earlier listener intercepted blur as focus moved outside this frame.
    vi.mocked(document.hasFocus).mockReturnValue(false);
    pageShow();
  });
  expect(reads).toHaveLength(1);
  expect(dom.textContent).toBe('--');
  await act(async () => { focusWindow(true); });
  expect(reads).toHaveLength(2);
  await act(async () => { reads[1]!.resolve('fresh'); });
  expect(dom.textContent).toBe('freshfresh');
});

it('discards a reply that arrives without focus and recovers on the next focus', async () => {
  const dom = mount();
  vi.mocked(document.hasFocus).mockReturnValue(false);
  await act(async () => { reads[0]!.resolve('late'); });
  expect(dom.textContent).toBe('--');
  await act(async () => { focusWindow(true); });
  expect(reads).toHaveLength(2);
  await act(async () => { reads[1]!.resolve('fresh'); });
  expect(dom.textContent).toBe('freshfresh');
});

it.each([1, 2])('retires completed data when %i of two readers rerender without focus', async count => {
  function Panel() {
    const [, refresh] = useReducer((value: number) => value + 1, 0);
    return <><button type="button" aria-label="Rerender" onClick={refresh} /><Reader strict /></>;
  }
  const { container } = render(
    <StrictMode>
      <MultiBackendProvider client={client} autoConnect={false}>
        <Panel />
        <Panel />
      </MultiBackendProvider>
    </StrictMode>
  );
  await act(async () => { reads[0]!.resolve('A'); });
  expect(container.textContent).toBe('AA');
  vi.mocked(document.hasFocus).mockReturnValue(false);
  await act(async () => {
    Array.from(container.querySelectorAll('button')).slice(0, count).forEach(button => button.click());
  });
  expect(container.textContent).toBe('--');
  await act(async () => { focusWindow(true); });
  expect(container.textContent).toBe('--');
  expect(reads).toHaveLength(2);
  await act(async () => { reads[1]!.resolve('B'); });
  await act(async () => { focusWindow(true); pageShow(); visibility(true); });
  expect(container.textContent).toBe('BB');
  expect(reads).toHaveLength(2);
});

it('does not consult browser focus during server rendering', () => {
  const html = renderToString(
    <MultiBackendProvider client={client} autoConnect={false}>
      <Reader strict />
    </MultiBackendProvider>
  );
  expect(html).toContain('<output>-</output>');
  expect(document.hasFocus).not.toHaveBeenCalled();
  expect(reads).toHaveLength(0);
});

it('does not reopen a suspended but visible page on focus before pageshow', async () => {
  const dom = mount();
  await act(async () => { reads[0]!.resolve('private'); });
  expect(document.hidden).toBe(false);
  act(() => {
    window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
    expect(dom.textContent).toBe('--');
  });
  await act(async () => { focusWindow(false); focusWindow(true); visibility(true); });
  expect(dom.textContent).toBe('--');
  expect(reads).toHaveLength(1);
  await act(async () => { pageShow(); });
  expect(reads).toHaveLength(2);
  await act(async () => { reads[1]!.resolve('fresh'); });
  expect(dom.textContent).toBe('freshfresh');
});

it.each([false, true])('keeps the document suspended across an observer gap, clearOnWindowBlur=%s', async strict => {
  const tree = (visit?: string) => (
    <StrictMode>
      <MultiBackendProvider client={client} autoConnect={false}>
        {visit && <Reader strict={strict} visitKey={visit} />}
        {visit && <Reader strict={strict} visitKey={visit} />}
      </MultiBackendProvider>
    </StrictMode>
  );
  const view = render(tree('first'));
  await act(async () => { reads[0]!.resolve('A'); });
  expect(view.container.textContent).toBe('AA');
  act(() => {
    window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
    focusWindow(false);
  });
  view.rerender(tree());
  view.rerender(tree('next'));
  await act(async () => { focusWindow(true); visibility(true); });
  expect(view.container.textContent).toBe('--');
  expect(reads).toHaveLength(1);
  await act(async () => { pageShow(); focusWindow(true); });
  expect(reads).toHaveLength(2);
  await act(async () => { reads[1]!.resolve('B'); });
  expect(view.container.textContent).toBe('BB');
});

it('keeps a pagehide barrier across a direct policy and React key replacement', async () => {
  const tree = (strict: boolean) => (
    <MultiBackendProvider client={client} autoConnect={false}>
      <Reader key={String(strict)} strict={strict} />
    </MultiBackendProvider>
  );
  const view = render(tree(false));
  act(() => { window.dispatchEvent(new Event('pagehide')); });
  view.rerender(tree(true));
  await act(async () => { focusWindow(true); visibility(true); });
  expect(reads).toHaveLength(1);
  expect(reads[0]!.signal.aborted).toBe(true);
  await act(async () => { pageShow(); });
  expect(reads).toHaveLength(2);
});

it('separates readers of the same key with different window-focus policies', async () => {
  const { container } = render(
    <MultiBackendProvider client={client} autoConnect={false}>
      <Reader strict={false} />
      <Reader strict />
    </MultiBackendProvider>
  );
  expect(reads).toHaveLength(2);
  act(() => { focusWindow(false); });
  const active = reads.filter(({ signal }) => !signal.aborted);
  expect(active).toHaveLength(1);
  await act(async () => { active[0]!.resolve('visible'); });
  expect(container.textContent).toBe('visible-');
  await act(async () => { focusWindow(true); });
  expect(reads).toHaveLength(3);
  await act(async () => { reads[2]!.resolve('focused'); });
  expect(container.textContent).toBe('visiblefocused');
});
