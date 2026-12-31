// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';
import SignInPage from '../../webapp/src/pages/auth/sign-in.js';

const form = vi.hoisted(() => ({ signIn: vi.fn(), initError: null, clearInitError: vi.fn() }));
vi.mock('src/auth/store', () => ({ useAuthStore: (select: (state: typeof form) => unknown) => select(form) }));
vi.mock('src/stores/backend-status.store', () => ({ useBackendOnline: () => true }));
afterEach(() => { cleanup(); form.signIn.mockReset(); });

it('masks the next password after a failed sign-in and resets the reveal control', async () => {
  form.signIn.mockRejectedValueOnce(Error('Invalid credentials'));
  render(<MemoryRouter><SignInPage /></MemoryRouter>);
  const password = screen.getByLabelText('Password');
  fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'example' } });
  fireEvent.change(password, { target: { value: 'first' } });
  fireEvent.click(screen.getByRole('button', { name: 'Show password', pressed: false }));
  expect(password).toHaveAttribute('type', 'text');
  expect(screen.getByRole('button', { name: 'Hide password', pressed: true })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Invalid username or password.');
  expect(password).toHaveValue('');
  expect(screen.getByRole('button', { name: 'Show password', pressed: false })).toBeVisible();
  fireEvent.change(password, { target: { value: 'next' } });
  expect(password).toHaveAttribute('type', 'password');
  expect(form.signIn).toHaveBeenCalledTimes(1);
});
