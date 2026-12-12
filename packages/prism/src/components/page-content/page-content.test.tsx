import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CardGrid, PageContent } from './page-content.js';

describe('PageContent', () => {
  it('composes responsive layout with theme callbacks and array overrides', () => {
    const { rerender } = render(
      <PageContent fill sx={theme => ({ paddingTop: theme.spacing(2) })}>Content</PageContent>,
    );
    const page = screen.getByText('Content');
    expect(getComputedStyle(page).paddingTop).toBe('16px');
    expect(getComputedStyle(page).minWidth).toMatch(/^0(px)?$/);
    rerender(
      <PageContent fill sx={[{ paddingTop: 1 }, false, theme => ({ paddingTop: theme.spacing(3) })]}>
        Content
      </PageContent>,
    );
    expect(getComputedStyle(page).paddingTop).toBe('24px');
  });

  it('keeps visible cards adjacent when an optional action is unavailable', () => {
    const { container } = render(
      <CardGrid><article>First</article>{false}{null}<article>Last</article></CardGrid>,
    );
    expect(container.firstElementChild?.children).toHaveLength(2);
  });
});
