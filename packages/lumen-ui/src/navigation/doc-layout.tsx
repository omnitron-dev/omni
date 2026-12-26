import React, { type ReactNode } from 'react';
import clsx from 'clsx';

export interface DocLayoutProps {
  sidebar?: ReactNode;
  sectionNav?: ReactNode;
  /** Existing main landmark, for a separately scrolling article. */
  mainRef?: React.Ref<HTMLElement>;
  children: ReactNode;
  className?: string;
}

export function DocLayout({ sidebar, sectionNav, mainRef, children, className }: DocLayoutProps): React.JSX.Element {
  return (
    <div className={clsx('lumen-doc-layout', className)}>
      {sidebar && <aside className="lumen-doc-sidebar">{sidebar}</aside>}
      <main className="lumen-doc-main" ref={mainRef}>{children}</main>
      {sectionNav && <div className="lumen-doc-toc" data-prism-section-rail="">{sectionNav}</div>}
    </div>
  );
}
