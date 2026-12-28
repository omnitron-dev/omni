import { render } from '@testing-library/react';
import { expect, it } from 'vitest';
import { PositionStrip } from '../../examples/position-strip.js';

it.each([1, 18, 19, 24])('reports one-based positions among %i items without controls or completion state', (count) => {
  const { container, getByTestId, rerender } = render(<PositionStrip count={count} />);
  const track = getByTestId('position-track');
  expect(track).toHaveAttribute('aria-hidden', 'true');
  expect(track.children).toHaveLength(count);
  expect(track.querySelector('[data-current]')).toBeNull();
  expect(getByTestId('position-label')).toHaveTextContent(`Всего ${count}`);

  for (const current of [1, count]) {
    rerender(<PositionStrip count={count} current={current} locale="en" />);
    expect(getByTestId('position-label')).toHaveTextContent(`${current} of ${count}`);
    expect(track.querySelectorAll('[data-current]')).toHaveLength(1);
    expect(track.children[current - 1]).toHaveAttribute('data-current', 'true');
    expect(container.querySelector('a, button, [tabindex], [role], progress, meter')).toBeNull();
  }

  rerender(<PositionStrip count={count} current={count + 1} />);
  expect(track.querySelector('[data-current]')).toBeNull();
  expect(getByTestId('position-label')).toHaveTextContent(`Всего ${count}`);
});

it('keeps the text for large sets and omits empty sets', () => {
  const { container, getByTestId, queryByTestId, rerender } = render(<PositionStrip count={1_000_000} current={42} />);
  expect(getByTestId('position-label')).toHaveTextContent('42 из 1000000');
  expect(queryByTestId('position-track')).toBeNull();
  rerender(<PositionStrip count={0} />);
  expect(container).toBeEmptyDOMElement();
});
