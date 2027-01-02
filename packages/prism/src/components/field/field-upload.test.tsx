import { StrictMode } from 'react';
import { renderToString } from 'react-dom/server';
import { FormProvider, useForm } from 'react-hook-form';
import type { FileRejection } from 'react-dropzone';
import { act, fireEvent, render, renderHook } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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

function deferredFiles() {
  let complete!: (files: File[]) => void;
  const pending = new Promise<File[]>((resolve) => {
    complete = resolve;
  });
  return { complete, pending };
}

it.each([
  { name: 'Box', Field: FieldUploadBox },
  { name: 'Avatar', Field: FieldUploadAvatar },
  { name: 'Upload', Field: FieldUpload },
])('clears a native selection after reset or replacement in $name', async ({ Field }) => {
  const { live } = trackUrls();
  const user = userEvent.setup();
  const file = image('same.png');
  const { result } = renderHook(() => useUpload(null));
  const view = () => <FormProvider {...result.current}><Field name="picture" /></FormProvider>;
  const { container, rerender } = render(view());
  const input = container.querySelector('input')!;
  await user.upload(input, file);
  rerender(view());
  expect(result.current.getValues('picture')).toBe(file);
  expect(input.files?.[0]).toBe(file);
  act(() => result.current.reset({ picture: null }));
  expect(input.files).toHaveLength(0);
  expect(input.value).toBe('');
  expect(live.size).toBe(0);
  await user.upload(input, file);
  expect(result.current.getValues('picture')).toBe(file);
  const replacement = image('same.png');
  act(() => result.current.setValue('picture', replacement));
  expect(input.files).toHaveLength(0);
  expect(result.current.getValues('picture')).toBe(replacement);
});

it('discards the native selection even when validation rejects a transformed File', async () => {
  const user = userEvent.setup();
  const { result } = renderHook(() => useUpload(null));
  const rejected = vi.fn<(errors: FileRejection[]) => void>();
  const { container, getByText, queryByText } = render(
    <FormProvider {...result.current}>
      <FieldUpload name="picture" maxSize={3} onDropRejected={rejected}
        getFilesFromEvent={async (event) => {
          if (!('target' in event) || !(event.target instanceof HTMLInputElement)) return [];
          return Array.from(event.target.files ?? [], file => new File([file], file.name, { type: file.type }));
        }} />
    </FormProvider>
  );
  const input = container.querySelector('input')!;
  await user.upload(input, image('same.png'));
  expect(rejected).toHaveBeenCalledTimes(1);
  expect(getByText('same.png')).toBeInTheDocument();
  expect(result.current.getValues('picture')).toBeNull();
  expect(input.files).toHaveLength(0);
  expect(input.value).toBe('');
  const error = rejected.mock.calls[0]![0][0]!.errors[0]!.message;
  expect(getByText(error)).toBeInTheDocument();
  await user.upload(input, new File(['ok'], 'same.png', { type: 'image/png' }));
  expect(result.current.getValues('picture')).toMatchObject({ name: 'same.png', size: 2 });
  expect(queryByText(error)).toBeNull();
});

it('does not clear the newer selection when an earlier file read finishes late', async () => {
  const user = userEvent.setup();
  const { result } = renderHook(() => useUpload(null));
  const { complete, pending } = deferredFiles();
  const next = new File(['ok'], 'next.png', { type: 'image/png' });
  const previous = image('previous.png');
  const read = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce([next]);
  const { container } = render(
    <FormProvider {...result.current}>
      <FieldUpload name="picture" maxSize={3} getFilesFromEvent={read} />
    </FormProvider>
  );
  const input = container.querySelector('input')!;
  await user.upload(input, previous);
  await user.upload(input, next);
  await act(async () => complete([previous]));
  expect(result.current.getValues('picture')).toBe(next);
  expect(input.files?.[0]).toBe(next);
});

it('clears a mixed picker batch but keeps the accepted file, stored URL and rejection message', async () => {
  const user = userEvent.setup();
  const { result } = renderHook(() => useUpload(['existing.png']));
  const { container, getByText } = render(
    <FormProvider {...result.current}>
      <FieldUpload name="picture" multiple maxSize={3} />
    </FormProvider>
  );
  const input = container.querySelector('input')!;
  const small = new File(['ok'], 'small.png', { type: 'image/png' });
  await user.upload(input, [small, image('large.png')]);
  expect(result.current.getValues('picture')).toEqual(['existing.png', small]);
  expect(getByText('large.png')).toBeInTheDocument();
  expect(input.files).toHaveLength(0);
});

it('clears the native batch after removing a selected file without clearing retained RHF files', async () => {
  const user = userEvent.setup();
  const a = image('a.png');
  const b = image('b.png');
  const { result } = renderHook(() => useUpload(['existing.png']));
  const { container, getByRole } = render(
    <FormProvider {...result.current}>
      <FieldUpload name="picture" multiple />
    </FormProvider>
  );
  const input = container.querySelector('input')!;
  await user.upload(input, [a, b]);
  expect(input.files).toHaveLength(2);
  await user.click(getByRole('button', { name: 'Remove a.png' }));
  expect(input.files).toHaveLength(0);
  expect(result.current.getValues('picture')).toEqual(['existing.png', b]);
});

it.each([
  { name: 'Box', Field: FieldUploadBox },
  { name: 'Avatar', Field: FieldUploadAvatar },
])('discards a delayed selection after a reset in Upload$name', async ({ Field }) => {
  const { live } = trackUrls();
  const { result } = renderHook(() => useUpload(null));
  const { complete, pending } = deferredFiles();
  const { container } = render(
    <FormProvider {...result.current}>
      <Field name="picture" getFilesFromEvent={() => pending} />
    </FormProvider>
  );
  const a = image('a.png');
  fireEvent.change(container.querySelector('input')!, { target: { files: [a] } });
  act(() => result.current.reset({ picture: 'saved.png' }));
  await act(async () => complete([a]));
  expect(result.current.getValues('picture')).toBe('saved.png');
  expect(live.size).toBe(0);
});

it.each([
  { name: 'Box', Field: FieldUploadBox },
  { name: 'Avatar', Field: FieldUploadAvatar },
  { name: 'Upload', Field: FieldUpload },
])('cancels an in-flight selection when reset restores the same empty value in $name', async ({ Field }) => {
  const user = userEvent.setup();
  const { result } = renderHook(() => useUpload(null));
  const { complete, pending } = deferredFiles();
  const file = image('same.png');
  const accepted = vi.fn();
  const read = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce([file]);
  const { container } = render(
    <FormProvider {...result.current}>
      <Field name="picture" getFilesFromEvent={read} onDropAccepted={accepted} />
    </FormProvider>
  );
  const input = container.querySelector('input')!;
  await user.upload(input, file);
  expect(input.files).toHaveLength(1);
  act(() => result.current.reset({ picture: null }));
  await act(async () => complete([file]));
  expect(result.current.getValues('picture')).toBeNull();
  expect(input.files).toHaveLength(0);
  expect(accepted).not.toHaveBeenCalled();
  await user.upload(input, file);
  expect(result.current.getValues('picture')).toBe(file);
  expect(accepted).toHaveBeenCalledOnce();
});

it('forgets rejected files and messages on reset even when the controlled value never changed', async () => {
  const { result } = renderHook(() => useUpload(null));
  const { container, getByText, queryByText } = render(
    <FormProvider {...result.current}>
      <FieldUpload name="picture" maxSize={3} />
    </FormProvider>
  );
  const user = userEvent.setup();
  const file = image('rejected.png');
  for (let i = 0; i < 2; i++) {
    await user.upload(container.querySelector('input')!, file);
    expect(getByText(file.name)).toBeInTheDocument();
    act(() => result.current.reset());
    expect(queryByText(file.name)).toBeNull();
  }
});

it('removes all files without submitting the enclosing form', async () => {
  const submit = vi.fn();
  const remove = vi.fn();
  const { result } = renderHook(() => useUpload(['existing.png']));
  const { getByRole } = render(
    <FormProvider {...result.current}>
      <form onSubmit={result.current.handleSubmit(submit)}>
        <FieldUpload name="picture" multiple onRemoveAll={remove} />
      </form>
    </FormProvider>
  );
  const button = getByRole('button', { name: 'Remove all' });
  button.focus();
  await userEvent.setup().keyboard('{Enter}');
  expect(remove).toHaveBeenCalledOnce();
  expect(result.current.getValues('picture')).toEqual([]);
  expect(submit).not.toHaveBeenCalled();
});

it('keeps a pending selection across ordinary edits, validation and submission', async () => {
  const { result } = renderHook(() => useForm<{ picture: File | null; title: string }>({
    defaultValues: { picture: null, title: '' },
  }));
  const { complete, pending } = deferredFiles();
  const file = image('pending.png');
  const view = () => <FormProvider {...result.current}>
    <FieldUploadBox name="picture" getFilesFromEvent={() => pending} />
  </FormProvider>;
  const { container, rerender } = render(view());
  const input = container.querySelector('input')!;
  act(() => result.current.reset({ picture: null, title: '' }));
  await userEvent.setup().upload(input, file);
  rerender(view());
  await act(async () => {
    result.current.setValue('title', 'draft');
    result.current.setValues({ title: 'draft2' });
    result.current.setValue('picture', null);
    await result.current.trigger('picture');
    await result.current.handleSubmit(() => {})();
    complete([file]);
  });
  expect(input.files?.[0]).toBe(file);
  expect(result.current.getValues('picture')).toBe(file);
});

it('does not bring back a removed file after a delayed drop', async () => {
  const { live } = trackUrls();
  const { result } = renderHook(() => useUpload([image('old.png')]));
  const { complete, pending } = deferredFiles();
  const { container, getByRole } = render(
    <FormProvider {...result.current}>
      <FieldUpload name="picture" multiple thumbnail getFilesFromEvent={() => pending} />
    </FormProvider>
  );
  const a = image('a.png');
  fireEvent.change(container.querySelector('input')!, { target: { files: [a] } });
  fireEvent.click(getByRole('button', { name: 'Remove old.png' }));
  expect(live.size).toBe(0);
  await act(async () => complete([a]));
  expect(result.current.getValues('picture')).toEqual([]);
  expect(live.size).toBe(0);
});

it('checks RHF even when a reset occurs in the same turn as a native selection', async () => {
  const { result } = renderHook(() => useUpload(null));
  const { container } = render(
    <FormProvider {...result.current}>
      <FieldUploadBox name="picture" />
    </FormProvider>
  );
  await act(async () => {
    fireEvent.change(container.querySelector('input')!, { target: { files: [image('a.png')] } });
    result.current.reset({ picture: 'saved.png' });
  });
  expect(result.current.getValues('picture')).toBe('saved.png');
});

it('retains existing files on a valid drop after an ordinary rerender', async () => {
  const { live } = trackUrls();
  const first = image('old.png');
  const second = image('a.png');
  const { result } = renderHook(() => useUpload([first]));
  const { complete, pending } = deferredFiles();
  const view = () => (
    <FormProvider {...result.current}>
      <FieldUpload name="picture" multiple thumbnail getFilesFromEvent={() => pending} />
    </FormProvider>
  );
  const { container, rerender, unmount } = render(view());
  fireEvent.change(container.querySelector('input')!, { target: { files: [second] } });
  rerender(view());
  await act(async () => complete([second]));
  expect(result.current.getValues('picture')).toEqual([first, second]);
  expect([...live.values()]).toEqual([first, second]);
  unmount();
  expect(live.size).toBe(0);
});

it.each(['renamed', 'disabled'])('invalidates an outstanding file selection when %s and restored', async (change) => {
  const { result } = renderHook(() => useUpload(null));
  const { complete, pending } = deferredFiles();
  const view = (changed = false) => (
    <FormProvider {...result.current}>
      <FieldUploadBox
        name={changed && change === 'renamed' ? 'other' : 'picture'}
        disabled={changed && change === 'disabled'}
        getFilesFromEvent={() => pending}
      />
    </FormProvider>
  );
  const { container, rerender } = render(view());
  const a = image('a.png');
  fireEvent.change(container.querySelector('input')!, { target: { files: [a] } });
  rerender(view(true));
  rerender(view());
  await act(async () => complete([a]));
  expect(result.current.getValues('picture')).toBeNull();
});
