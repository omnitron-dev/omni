import { createRef } from 'react';
import { fireEvent, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { ImageAction } from './index.js';

it.each(['avatar', 'banner'] as const)('centers the %s action and dims only a loaded preview', variant => {
  const view = (src?: string, open?: boolean) => (
    <ImageAction variant={variant} src={src} label="Choose photo" onClick={() => {}} open={open} />
  );
  const { container, getByRole, rerender } = render(view());
  const button = getByRole('button', { name: 'Choose photo' });
  const camera = button.querySelector('svg')!;
  const opacity = () => getComputedStyle(camera).opacity;
  expect(camera).toHaveAttribute('data-prism-icon', 'camera');
  expect(button).toHaveStyle({ alignItems: 'center', justifyContent: 'center' });
  expect(button).not.toHaveAttribute('aria-expanded');
  expect(container.querySelector('img')).toBeNull();
  expect(opacity()).toBe('1');
  rerender(view('/first'));
  const first = container.querySelector('img')!;
  fireEvent.load(first);
  expect(opacity()).toBe('0.55');
  rerender(view('/first', true));
  expect(button).toHaveAttribute('aria-expanded', 'true');
  expect(opacity()).toBe('1');
  rerender(view('/first', false));
  expect(opacity()).toBe('0.55');
  fireEvent.error(first);
  expect(opacity()).toBe('1');
  rerender(view('/next'));
  const next = container.querySelector('img')!;
  expect(next).not.toBe(first);
  fireEvent.load(next);
  fireEvent.error(first);
  expect(opacity()).toBe('0.55');
  rerender(view(''));
  expect(opacity()).toBe('1');
  expect(getByRole('button')).toBe(button);
});

it.each(['avatar', 'banner'] as const)('can dim an empty %s without hiding a failed request', variant => {
  const view = (src: string | null, open = false) => (
    <ImageAction variant={variant} src={src} fallback="A" label="Choose image" onClick={() => {}} dimEmpty open={open} />
  );
  const { container, getByRole, rerender } = render(view(null));
  const button = getByRole('button', { name: 'Choose image' });
  const opacity = () => getComputedStyle(button.querySelector('svg')!).opacity;
  expect(opacity()).toBe('0.55');
  rerender(view('', true));
  expect(opacity()).toBe('1');
  rerender(view('/broken'));
  fireEvent.error(container.querySelector('img')!);
  expect(opacity()).toBe('1');
  rerender(view('  '));
  expect(container.querySelector('img')).toBeNull();
  expect(opacity()).toBe('0.55');
  expect(getByRole('button')).toBe(button);
});

it('keeps initials, image description and synchronous action independent across a failed preview', () => {
  const choose = vi.fn();
  const view = (src?: string) => (
    <>
      <span id="help">PNG or JPEG</span>
      <ImageAction variant="avatar" src={src} alt="Ada" fallback="A" aria-describedby="help"
        label="Replace picture" onClick={choose} />
    </>
  );
  const { container, getByRole, rerender } = render(view());
  const button = getByRole('button', { name: 'Replace picture' });
  expect(button).toHaveAttribute('type', 'button');
  expect(button).toHaveAccessibleDescription('PNG or JPEG');
  expect(getByRole('img', { name: 'Ada' })).toHaveTextContent('A');
  button.focus();
  rerender(view('/broken'));
  fireEvent.error(getByRole('img', { name: 'Ada' }));
  expect(getByRole('img', { name: 'Ada' })).toHaveTextContent('A');
  expect(container.querySelector('img')).toBeNull();
  expect(button).toHaveFocus();
  button.click();
  expect(choose).toHaveBeenCalledTimes(1);
  rerender(view('/new'));
  expect(getByRole('img', { name: 'Ada' })).toHaveAttribute('src', '/new');
  expect(button).toHaveFocus();
});

it('keeps the keyboard target, opens the chosen action once and passes file drags through', async () => {
  const user = userEvent.setup();
  const action = vi.fn(), remove = vi.fn(), submit = vi.fn();
  const ref = createRef<HTMLButtonElement>();
  const view = (src: string, dragging = false, disabled = false) => (
    <form onSubmit={submit}>
      <ImageAction ref={ref} variant="banner" src={src} label="Change cover" onClick={action}
        aria-haspopup="menu" aria-controls="edit" dragging={dragging} disabled={disabled} />
      <button type="button" onClick={remove}>Remove cover</button>
    </form>
  );
  const { getByRole, container, rerender } = render(view('/cover'));
  const button = getByRole('button', { name: 'Change cover' });
  const frame = container.querySelector('form')!.firstElementChild!;
  expect(ref.current).toBe(button);
  expect(button).toHaveAttribute('aria-controls', 'edit');
  fireEvent.load(container.querySelector('img')!);
  await user.tab();
  expect(button).toHaveFocus();
  expect(getComputedStyle(button.querySelector('svg')!).opacity).toBe('1');
  await user.keyboard('{Enter} ');
  expect(action).toHaveBeenCalledTimes(2);
  rerender(view('/second', true));
  expect(button).toHaveFocus();
  expect(getComputedStyle(frame).pointerEvents).toBe('none');
  rerender(view('/second'));
  expect(getComputedStyle(frame).pointerEvents).not.toBe('none');
  await user.click(button);
  await user.tab();
  expect(getByRole('button', { name: 'Remove cover' })).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(remove).toHaveBeenCalledTimes(1);
  rerender(view('/second', false, true));
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(action).toHaveBeenCalledTimes(3);
  expect(submit).not.toHaveBeenCalled();
});
