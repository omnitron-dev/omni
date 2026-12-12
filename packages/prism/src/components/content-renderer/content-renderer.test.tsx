import type { ReactNode } from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ContentRenderer } from './content-renderer.js';

function RouterLink({ to, children }: { to: string; children?: ReactNode }) {
  return <a data-route={to} href={to}>{children}</a>;
}

describe('ContentRenderer', () => {
  it.each([false, true])('uses the host router for internal rich text links (string=%s)', (string) => {
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'Overview', marks: [{ type: 'link', attrs: { href: '/overview' } }] },
    ] }] };
    render(<ContentRenderer content={string ? JSON.stringify(doc) : doc} routerLinkComponent={RouterLink} />);
    expect(screen.getByRole('link', { name: 'Overview' })).toHaveAttribute('data-route', '/overview');
  });

  it('keeps an invalid nested node from interrupting other content', () => {
    const invalid = { type: 'doc', content: [{ type: 'paragraph', content: [null] }] };
    render(<><ContentRenderer content={invalid} /><ContentRenderer content="Other document" /></>);
    expect(screen.getByText('Other document')).toBeInTheDocument();
  });

  it('keeps text and formatting on both sides of successive spoilers', () => {
    const { container } = render(<ContentRenderer content="one ||two|| **three** ||four||" />);
    expect(container.textContent).toContain('one two three four');
    expect(screen.getByText('three').tagName).toBe('STRONG');
  });

  it('renders shared nodes but rejects circular documents', () => {
    const paragraph = { type: 'paragraph', content: [{ type: 'text', text: 'Repeated' }] };
    const cyclic: { type: string; content: unknown[] } = { type: 'paragraph', content: [] };
    cyclic.content.push(cyclic);
    render(<>
      <ContentRenderer content={{ type: 'doc', content: [cyclic] }} />
      <ContentRenderer content={{ type: 'doc', content: [paragraph, paragraph] }} />
    </>);
    expect(screen.getAllByText('Repeated')).toHaveLength(2);
  });

  it('validates display attributes and leaves external URLs outside the application router', () => {
    const heading = { type: 'heading', attrs: { level: {}, id: [] }, content: [
      { type: 'text', text: 'Manual', marks: [{ type: 'internalLink', attrs: { to: 'https://example.org/' } }] },
    ] };
    render(<ContentRenderer content={{ type: 'doc', content: [heading] }} routerLinkComponent={RouterLink} />);
    expect(screen.getByRole('heading', { level: 2 })).toHaveAttribute('id', 'manual');
    expect(screen.getByRole('link')).toHaveAttribute('href', 'https://example.org/');
    expect(screen.getByRole('link')).not.toHaveAttribute('data-route');
  });
});
