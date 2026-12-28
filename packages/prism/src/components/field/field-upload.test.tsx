import { StrictMode } from 'react';
import { renderToString } from 'react-dom/server';
import { FormProvider, useForm } from 'react-hook-form';
import { act, fireEvent, render, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { FieldUpload, FieldUploadAvatar, FieldUploadBox, type UploadValue } from './field-upload.js';

afterEach(() => vi.restoreAllMocks());

function image(name: string) {
  return new File(['pixels'], name, { type: 'image/png' });
}

function trackUrls() {
  const live = new Map<string, Blob>();
  let serial = 0;
  const create = vi.spyOn(URL, 'createObjectURL').mockImplementation((file) => {
    const url = `blob:preview-${++serial}`;
    live.set(url, file as Blob);
    return url;
  });
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
    expect(live.delete(url)).toBe(true);
  });
  return { create, revoke, live };
}

function useUpload(value: UploadValue) {
  return useForm<{ picture: UploadValue }>({ defaultValues: { picture: value } });
}

it('creates no object URLs for uncommitted server renders', () => {
  const { create } = trackUrls();
  function Form() {
    const form = useUpload(image('test.png'));
    return (
      <FormProvider {...form}>
        <FieldUploadBox name="picture" />
        <FieldUploadAvatar name="picture" />
        <FieldUpload name="picture" thumbnail />
      </FormProvider>
    );
  }
  renderToString(<Form />);
  expect(create).not.toHaveBeenCalled();
});

it.each([
  { name: 'Box', Field: FieldUploadBox },
  { name: 'Avatar', Field: FieldUploadAvatar },
])('keeps the active preview live in StrictMode for Upload$name', ({ Field }) => {
  const { create, revoke, live } = trackUrls();
  const first = image('same.png');
  const next = image('same.png');
  const { result } = renderHook(() => useUpload(first));
  const view = () => (
    <StrictMode>
      <FormProvider {...result.current}>
        <Field name="picture" />
      </FormProvider>
    </StrictMode>
  );
  const { container, rerender, unmount } = render(view());
  const preview = () =>
    Field === FieldUploadBox
      ? getComputedStyle(container.querySelector('input')!.parentElement!).backgroundImage
      : container.querySelector('img')?.getAttribute('src');

  const initial = create.mock.calls.length;
  for (let i = 0; i < 10; i++) rerender(view());
  expect(create).toHaveBeenCalledTimes(initial);
  expect([...live.values()]).toEqual([first]);
  const original = [...live.keys()][0]!;
  expect(preview()).toContain(original);
  const originalClass = container.querySelector('input')!.parentElement!.className;

  act(() => result.current.setValue('picture', next));
  expect(live.has(original)).toBe(false);
  expect([...live.values()][0]).toBe(next);
  expect(preview()).toContain([...live.keys()][0]);
  expect(container.querySelector('input')!.parentElement!.className).toBe(originalClass);
  act(() => result.current.setValue('picture', 'blob:provided'));
  expect(preview()).toContain('blob:provided');
  expect(live.size).toBe(0);
  act(() => result.current.setValue('picture', null));
  expect(preview() ?? '').not.toContain('blob:');
  act(() => result.current.setValue('picture', first));
  expect(preview()).toContain([...live.keys()][0]);
  unmount();
  expect(live.size).toBe(0);
  expect(revoke).toHaveBeenCalledTimes(create.mock.calls.length);
});

it('preserves surviving thumbnails, including duplicate file references, across removal and reordering', () => {
  const { live, create, revoke } = trackUrls();
  const a = image('a.png');
  const b = image('b.png');
  const text = new File(['text'], 'note.txt', { type: 'text/plain' });
  const { result } = renderHook(() => useUpload([a, b, b, text, 'blob:provided']));
  const view = (thumbnail: boolean) => (
    <FormProvider {...result.current}>
      <FieldUpload name="picture" multiple thumbnail={thumbnail} />
    </FormProvider>
  );
  const { getByRole, getAllByAltText, rerender, unmount } = render(view(true));
  expect(create).toHaveBeenCalledTimes(2);
  const src = getAllByAltText('b.png')[0]!.getAttribute('src')!;
  act(() => result.current.setValue('picture', [b, a]));
  expect(getAllByAltText('b.png')[0]).toHaveAttribute('src', src);
  fireEvent.click(getByRole('button', { name: 'Remove a.png' }));
  expect([...live.keys()]).toEqual([src]);
  expect(create).toHaveBeenCalledTimes(2);
  rerender(view(false));
  expect(live.size).toBe(0);
  rerender(view(true));
  expect(live.size).toBe(1);
  unmount();
  expect(live.size).toBe(0);
  expect(revoke).toHaveBeenCalledTimes(create.mock.calls.length);
});
