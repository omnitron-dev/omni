import { createRef } from 'react';
import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Image, ImageWithDefault } from './index.js';

describe('Image source changes', () => {
  it('switches synchronously, keeps the wrapper and ignores stale loads and errors', () => {
    const ref = createRef<HTMLDivElement>();
    const onLoad = vi.fn();
    const onError = vi.fn();
    const view = (src: string) => (
      <Image ref={ref} src={src} alt="Photo" fallbackSrc="/backup" onLoad={onLoad} onError={onError} />
    );
    const { getByRole, rerender } = render(view('/a'));
    const root = ref.current;
    const first = getByRole('img');
    fireEvent.load(first);
    expect(getComputedStyle(first).opacity).toBe('1');
    rerender(view('/b'));
    const second = getByRole('img');
    expect(second).toHaveAttribute('src', '/b');
    expect(second).not.toBe(first);
    expect(ref.current).toBe(root);
    expect(getComputedStyle(second).opacity).toBe('0');
    fireEvent.error(first);
    fireEvent.load(first);
    expect(onError).not.toHaveBeenCalled();
    expect(onLoad).toHaveBeenCalledTimes(1);
    expect(getByRole('img')).toBe(second);
    fireEvent.load(second);
    expect(getComputedStyle(second).opacity).toBe('1');
    expect(onLoad).toHaveBeenCalledTimes(2);
  });

  it('never reuses a previous success when returning via a still-pending request', () => {
    const { getByRole, rerender } = render(<Image src="/a" alt="A" />);
    const first = getByRole('img');
    fireEvent.load(first);
    rerender(<Image src="/b" alt="B" />);
    const pending = getByRole('img');
    rerender(<Image src="/a" alt="A again" />);
    const last = getByRole('img');
    expect(last).not.toBe(first);
    fireEvent.load(pending);
    expect(getComputedStyle(last).opacity).toBe('0');
    fireEvent.load(last);
    expect(getComputedStyle(last).opacity).toBe('1');
  });

  it('uses a fresh plain fallback, then restores responsive sources after a terminal error', () => {
    const onLoad = vi.fn();
    const onError = vi.fn();
    const view = (srcSet: string) => (
      <Image
        src="/base"
        srcSet={srcSet}
        sizes="50vw"
        alt="Responsive"
        fallbackSrc="/backup"
        fallback={<span>Unavailable</span>}
        onLoad={onLoad}
        onError={onError}
      />
    );
    const { getByRole, getByText, queryByRole, rerender } = render(view('/a 320w'));
    const primary = getByRole('img');
    fireEvent.error(primary);
    const backup = getByRole('img');
    expect(backup).toHaveAttribute('src', '/backup');
    expect(backup).not.toHaveAttribute('srcset');
    expect(backup).not.toHaveAttribute('sizes');
    fireEvent.load(primary);
    expect(onLoad).not.toHaveBeenCalled();
    fireEvent.error(backup);
    expect(queryByRole('img')).toBeNull();
    expect(getByText('Unavailable')).toBeInTheDocument();
    expect(onError).toHaveBeenCalledTimes(2);
    rerender(view('/b 320w'));
    const next = getByRole('img');
    expect(next).toHaveAttribute('src', '/base');
    expect(next).toHaveAttribute('srcset', '/b 320w');
    expect(next).toHaveAttribute('sizes', '50vw');
    expect(getComputedStyle(next).opacity).toBe('0');
    fireEvent.load(next);
    expect(onLoad).toHaveBeenCalledTimes(1);
  });

  it('does not retry the same URL and recovers from the default fallback without a remount', () => {
    const { getByRole, queryByRole, rerender } = render(<ImageWithDefault src="/a" fallbackSrc="/a" alt="A" />);
    fireEvent.error(getByRole('img'));
    expect(queryByRole('img')).toBeNull();
    rerender(<ImageWithDefault src="/b" alt="B" />);
    expect(getByRole('img')).toHaveAttribute('src', '/b');
  });

  it('tries the plain URL once when a responsive candidate failed, then accepts a new fallback', () => {
    const view = (fallbackSrc?: string) => (
      <Image src="/base" srcSet="/wide 2x" alt="Preview" fallbackSrc={fallbackSrc} fallback="No preview" />
    );
    const { getByRole, rerender, getByText } = render(view('/base'));
    fireEvent.error(getByRole('img'));
    const plain = getByRole('img');
    expect(plain).toHaveAttribute('src', '/base');
    expect(plain).not.toHaveAttribute('srcset');
    fireEvent.error(plain);
    expect(getByText('No preview')).toBeInTheDocument();
    rerender(view('/replacement'));
    expect(getByRole('img')).toHaveAttribute('src', '/replacement');
    rerender(view());
    expect(getByText('No preview')).toBeInTheDocument();
  });

  it('keeps the placeholder until the active attempt completes and clears a failed unhandled request', () => {
    const { getByRole, rerender } = render(<Image src="/a" alt="A" />);
    const first = getByRole('img');
    expect(first.previousElementSibling).not.toBeNull();
    fireEvent.error(first);
    expect(first.previousElementSibling).toBeNull();
    expect(first).not.toHaveAttribute('src');
    rerender(<Image src="/b" alt="B" />);
    const next = getByRole('img');
    expect(next.previousElementSibling).not.toBeNull();
    fireEvent.load(first);
    expect(next.previousElementSibling).not.toBeNull();
    fireEvent.load(next);
    expect(next.previousElementSibling).toBeNull();
  });

  it('only reloads changed image candidates, keeping a successful primary on presentation changes', () => {
    const view = (sizes: string, alt: string, fallbackSrc: string) => (
      <Image src="/base" srcSet="/a 320w, /b 640w" sizes={sizes} alt={alt} fallbackSrc={fallbackSrc} />
    );
    const { getByRole, rerender } = render(view('40vw', 'A', '/first'));
    const first = getByRole('img');
    fireEvent.load(first);
    rerender(view('40vw', 'B', '/second'));
    expect(getByRole('img', { name: 'B' })).toBe(first);
    expect(getComputedStyle(first).opacity).toBe('1');
    rerender(view('80vw', 'B', '/second'));
    const next = getByRole('img');
    expect(next).not.toBe(first);
    expect(getComputedStyle(next).opacity).toBe('0');
    fireEvent.error(next);
    const backup = getByRole('img');
    expect(backup).toHaveAttribute('src', '/second');
    fireEvent.load(backup);
    expect(getComputedStyle(backup).opacity).toBe('1');
    rerender(view('80vw', 'B', '/third'));
    expect(getByRole('img')).toHaveAttribute('src', '/third');
    expect(getComputedStyle(getByRole('img')).opacity).toBe('0');
  });
});
