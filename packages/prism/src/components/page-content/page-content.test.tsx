import { describe, expect, it } from 'vitest';
import { createRef } from 'react';
import { render, screen } from '@testing-library/react';
import { CardGrid, PageContent } from './page-content.js';
import { ChangelogTimeline } from '../changelog/changelog-timeline.js';
import { DocLayout } from '../doc-layout/doc-layout.js';

describe('PageContent', () => {
  it('exposes the existing main landmark to an embedded document reader', () => {
    const mainRef = createRef<HTMLElement>();
    const { unmount } = render(<DocLayout mainRef={mainRef}>Article</DocLayout>);
    expect(mainRef.current).toBe(screen.getByRole('main'));
    unmount();
    expect(mainRef.current).toBeNull();
  });
  it('applies the same theme and ordered overrides in documentation and change history', () => {
    const { container } = render(
      <DocLayout sx={theme => ({ paddingTop: theme.spacing(2) })}>
        <ChangelogTimeline sx={[false, { paddingTop: 1 }, theme => ({ paddingTop: theme.spacing(3) })]}>
          Release notes
        </ChangelogTimeline>
      </DocLayout>,
    );
    expect(getComputedStyle(container.firstElementChild!).paddingTop).toBe('16px');
    expect(getComputedStyle(screen.getByText('Release notes')).paddingTop).toBe('24px');
  });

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
