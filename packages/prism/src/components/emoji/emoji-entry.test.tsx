import { fireEvent, render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { Emoji, type EmojiProps, type EmojiSet } from './index.js';

vi.mock('../emoji-picker/data/emoji-data.json', () => {
  throw new Error('Displaying a reaction must not import the picker catalogue');
});

it('renders a native reaction without loading the picker', () => {
  const set: EmojiSet = 'native';
  const props: EmojiProps = { native: '👍🏽', set, alt: 'Like' };
  const { getByRole } = render(<Emoji {...props} />);
  expect(getByRole('img', { name: 'Like' })).toHaveTextContent('👍🏽');
});

it('derives a Twemoji URL from Unicode and preserves the label if the image fails', () => {
  const { getByRole } = render(<Emoji native="❤️" alt="Heart" />);
  const image = getByRole('img', { name: 'Heart' });
  expect(image.getAttribute('src')).toMatch(/\/2764\.svg$/);
  fireEvent.error(image);
  expect(getByRole('img', { name: 'Heart' })).toHaveTextContent('❤️');
});

it('keeps a failed reaction native on rerender and retries Twitter for a different reaction', () => {
  const { getByRole, rerender } = render(<Emoji native="❤️" alt="Heart" />);
  fireEvent.error(getByRole('img', { name: 'Heart' }));
  rerender(<Emoji native="❤️" alt="Love" size={18} />);
  expect(getByRole('img', { name: 'Love' })).toHaveTextContent('❤️');

  rerender(<Emoji native="👍🏽" alt="Like" size={18} />);
  expect(getByRole('img', { name: 'Like' }).getAttribute('src')).toMatch(/\/1f44d-1f3fd\.svg$/);
  rerender(<Emoji native="❤️" alt="Heart" />);
  expect(getByRole('img', { name: 'Heart' }).getAttribute('src')).toMatch(/\/2764\.svg$/);
});

it('ignores a late image error when a chip has been reused for another reaction', () => {
  const { getByRole, rerender } = render(<Emoji native="👍" />);
  const previous = getByRole('img', { name: '👍' });
  rerender(<Emoji native="👋" />);
  fireEvent.error(previous);
  expect(getByRole('img', { name: '👋' }).getAttribute('src')).toMatch(/\/1f44b\.svg$/);
});
