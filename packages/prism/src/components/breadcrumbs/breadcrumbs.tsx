'use client';

/**
 * Custom Breadcrumbs Component
 *
 * Full-featured navigation breadcrumbs with heading, back link, action slot,
 * and more links section. Adapted from minimal-vite-ts patterns.
 *
 * @module components/breadcrumbs
 */

import type { ReactNode, ElementType } from 'react';
import { styled } from '@mui/material/styles';
import MuiBreadcrumbs from '@mui/material/Breadcrumbs';
import Link from '@mui/material/Link';
import SvgIcon from '@mui/material/SvgIcon';
import type { SxProps, Theme } from '@mui/material/styles';
import type { BreadcrumbsProps as MuiBreadcrumbsProps } from '@mui/material/Breadcrumbs';

// =============================================================================
// TYPES
// =============================================================================

/** Individual breadcrumb link definition. */
export interface BreadcrumbLinkProps {
  /** Link label */
  name?: string;
  /** Link href */
  href?: string;
  /** Link icon, rendered at 20 by 20 pixels. */
  icon?: ReactNode;
  /** Whether the link is disabled */
  disabled?: boolean;
}

/** Props for the MoreLinks sub-component. */
export interface MoreLinksProps extends React.ComponentProps<'ul'> {
  /** Array of external link URLs */
  links?: string[];
  /** MUI sx prop */
  sx?: SxProps<Theme>;
}

/** Slot props for customizing sub-components. */
export interface BreadcrumbsSlotProps {
  breadcrumbs?: Partial<MuiBreadcrumbsProps>;
  heading?: React.ComponentProps<'h1'>;
  content?: React.ComponentProps<'div'>;
  container?: React.ComponentProps<'div'>;
  moreLinks?: Omit<MoreLinksProps, 'links'>;
}

/** Custom slot overrides. */
export interface BreadcrumbsSlots {
  /** Override the entire breadcrumbs section */
  breadcrumbs?: ReactNode;
}

/** Props for the Breadcrumbs component. */
export interface BreadcrumbsProps extends React.ComponentProps<'div'> {
  /** MUI sx prop */
  sx?: SxProps<Theme>;
  /** Page heading displayed above breadcrumbs */
  heading?: string;
  /** Keep the last breadcrumb link active (clickable) */
  activeLast?: boolean;
  /** Back navigation href — displays arrow icon before heading */
  backHref?: string;
  /** Action element rendered on the right side */
  action?: ReactNode;
  /** Breadcrumb link items */
  links?: BreadcrumbLinkProps[];
  /** External reference links displayed below breadcrumbs */
  moreLinks?: string[];
  /**
   * Custom link component for client-side routing (e.g. react-router's Link).
   * The component receives `to` (from href) and `children` props.
   * When provided, breadcrumb links use this instead of native `<a>` tags.
   */
  linkComponent?: ElementType;
  /** Slot overrides */
  slots?: BreadcrumbsSlots;
  /** Slot prop overrides */
  slotProps?: Partial<BreadcrumbsSlotProps>;
}

// =============================================================================
// STYLED COMPONENTS
// =============================================================================

const BreadcrumbsRoot = styled('div')(({ theme }) => ({
  minWidth: 0,
  display: 'flex',
  flexDirection: 'column',
  gap: theme.spacing(2),
}));

const BreadcrumbsHeading = styled('h1')(({ theme }) => ({
  ...theme.typography.h4,
  margin: 0,
  padding: 0,
  minWidth: 0,
  overflowWrap: 'anywhere',
  [theme.breakpoints.down('sm')]: theme.typography.h5,
}));

const BreadcrumbsContainer = styled('div')(({ theme }) => ({
  display: 'flex',
  flexWrap: 'wrap',
  gap: theme.spacing(2),
  alignItems: 'center',
  justifyContent: 'space-between',
  '& > *': { minWidth: 0, maxWidth: '100%' },
}));

const BreadcrumbsContent = styled('div')(({ theme }) => ({
  minWidth: 0,
  display: 'flex',
  flex: '1 1 auto',
  gap: theme.spacing(1),
  flexDirection: 'column',
  '& .MuiBreadcrumbs-li': { minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere' },
}));

const BreadcrumbsSeparator = styled('span')(({ theme }) => ({
  width: 4,
  height: 4,
  borderRadius: '50%',
  backgroundColor: (theme.vars ?? theme).palette.text.disabled,
}));

/**
 * Breadcrumb item base. Three visual states:
 *
 *   - `clickable` (default — link with `href`)  → `text.secondary`
 *     so the user can distinguish "I can navigate here" from
 *     "you are here" at rest, not just on hover. Pre-fix every
 *     item rendered in `text.primary` and the only differentiator
 *     was the link underline, which appears only on hover.
 *
 *   - `disabled` (terminal / current page — the last link by
 *     default) → `text.primary` and `fontWeight: 600`. The current
 *     location should be the MOST prominent crumb in the trail;
 *     the prior styling greyed it out, which read as "this item is
 *     unavailable" instead of "this is where you are".
 */
const ItemRoot = styled('div', {
  shouldForwardProp: (prop: string) => prop !== 'disabled',
})<{ disabled?: boolean }>(({ disabled, theme }) => ({
  ...theme.typography.body2,
  minWidth: 0,
  maxWidth: '100%',
  overflowWrap: 'anywhere',
  alignItems: 'center',
  gap: theme.spacing(0.5),
  display: 'inline-flex',
  color: (theme.vars ?? theme).palette.text.secondary,
  ...(disabled && {
    cursor: 'default',
    pointerEvents: 'none',
    color: (theme.vars ?? theme).palette.text.primary,
    fontWeight: 600,
  }),
}));

const ItemIcon = styled('span')({
  display: 'inline-flex',
  flexShrink: 0,
  // Emotion can emit a stylesheet beside the icon during server rendering.
  '& > :not(style)': {
    width: 20,
    height: 20,
  },
});

const MoreLinksRoot = styled('ul')({
  display: 'flex',
  flexDirection: 'column',
  '& > li': { display: 'flex' },
});

// =============================================================================
// ARROW BACK ICON
// =============================================================================

function ArrowBackIcon() {
  return (
    <SvgIcon sx={{ fontSize: 18 }}>
      <path d="M15.41 7.41L14 6l-6 6 6 6 1.41-1.41L10.83 12z" />
    </SvgIcon>
  );
}

// =============================================================================
// SUB-COMPONENTS
// =============================================================================

const linkTarget = {
  display: 'inline-flex',
  minWidth: 24,
  minHeight: 24,
  alignItems: 'center',
} as const;

/** Back link with arrow icon for navigation. */
function BackLink({
  href,
  label,
  sx,
  linkComponent,
}: {
  href: string;
  label?: string;
  sx?: SxProps<Theme>;
  linkComponent?: ElementType;
}) {
  const linkProps = linkComponent ? { component: linkComponent, to: href } : { href };

  return (
    <Link
      color="inherit"
      underline="none"
      sx={[
        (theme) => ({
          ...linkTarget,
          verticalAlign: 'middle',
          '& .PrismBackLinkIcon': {
            verticalAlign: 'inherit',
            transform: 'translateY(-1px)',
            marginInlineEnd: theme.spacing(1),
            flexShrink: 0,
            transition: theme.transitions.create('opacity', {
              duration: theme.transitions.duration.shorter,
            }),
          },
          '&:hover .PrismBackLinkIcon': { opacity: 0.48 },
        }),
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
      {...linkProps}
    >
      <span className="PrismBackLinkIcon">
        <ArrowBackIcon />
      </span>
      {label}
    </Link>
  );
}

/** Individual breadcrumb link with optional icon. */
function BreadcrumbLink({
  href,
  icon,
  name,
  disabled,
  current,
  linkComponent,
}: BreadcrumbLinkProps & { current?: boolean; linkComponent?: ElementType }) {
  const content = (
    <ItemRoot disabled={disabled} aria-current={current ? 'page' : undefined}>
      {icon && <ItemIcon>{icon}</ItemIcon>}
      {name}
    </ItemRoot>
  );

  if (href && !disabled) {
    const linkProps = linkComponent ? { component: linkComponent, to: href } : { href };

    return (
      <Link color="inherit" sx={{ ...linkTarget, maxWidth: '100%' }} {...linkProps}>
        {content}
      </Link>
    );
  }

  return content;
}

/**
 * Schemes an external reference link may use.
 *
 * `moreLinks` takes raw strings and renders them as anchors. If any consumer
 * ever feeds it a value that originated server-side, `javascript:` and
 * `data:` URLs become script execution on click. The component cannot know
 * where its strings came from, so it refuses the dangerous ones outright —
 * a library should be safe by default, not safe when used carefully.
 */
const SAFE_LINK_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:']);

function isSafeExternalLink(href: string): boolean {
  const trimmed = href.trim();
  // Relative and protocol-relative URLs carry no scheme of their own.
  if (trimmed.startsWith('/') || trimmed.startsWith('#')) return true;
  try {
    return SAFE_LINK_SCHEMES.has(new URL(trimmed, 'https://placeholder.invalid').protocol);
  } catch {
    return false;
  }
}

/** List of external reference links. */
function MoreLinks({ links, sx, ...other }: MoreLinksProps) {
  return (
    <MoreLinksRoot sx={sx} {...other}>
      {links?.filter(isSafeExternalLink).map((href) => (
        <li key={href}>
          <Link href={href} variant="body2" target="_blank" rel="noopener noreferrer"
            sx={{ ...linkTarget, overflowWrap: 'anywhere' }}>
            {href}
          </Link>
        </li>
      ))}
    </MoreLinksRoot>
  );
}

// =============================================================================
// MAIN COMPONENT
// =============================================================================

/**
 * Breadcrumbs - Full-featured navigation breadcrumbs with heading, back link,
 * action slot, and more links section.
 *
 * @example
 * ```tsx
 * // Simple usage
 * <Breadcrumbs
 *   heading="Product List"
 *   links={[
 *     { name: 'Home', href: '/' },
 *     { name: 'Products', href: '/products' },
 *     { name: 'Electronics' },
 *   ]}
 * />
 *
 * // With back link and action
 * <Breadcrumbs
 *   heading="Edit Product"
 *   backHref="/products"
 *   action={<Button variant="contained">Save</Button>}
 *   links={[
 *     { name: 'Home', href: '/' },
 *     { name: 'Products', href: '/products' },
 *     { name: 'Edit' },
 *   ]}
 * />
 * ```
 */
export function Breadcrumbs({
  sx,
  action,
  backHref,
  heading,
  slots = {},
  links = [],
  moreLinks = [],
  slotProps = {},
  activeLast = false,
  linkComponent,
  ...other
}: BreadcrumbsProps): ReactNode {
  // When the page title is also the inert final label, render it once.
  // Use the original indices so its parent remains a navigable ancestor.
  const last = links.at(-1);
  const titleIsCurrent = !!heading && heading === last?.name && !last.icon
    && !activeLast && !slots.breadcrumbs;
  const trail = titleIsCurrent ? links.slice(0, -1) : links;
  const renderHeading = () => (
    <BreadcrumbsHeading aria-current={titleIsCurrent ? 'page' : undefined} {...slotProps?.heading}>
      {backHref ? <BackLink href={backHref} label={heading} linkComponent={linkComponent} /> : heading}
    </BreadcrumbsHeading>
  );

  const renderLinks = () =>
    slots?.breadcrumbs ?? (
      <MuiBreadcrumbs separator={<BreadcrumbsSeparator />} {...slotProps?.breadcrumbs}>
        {trail.map((link, index) => (
          <BreadcrumbLink
            key={`${link.href ?? link.name ?? ''}-${index}`}
            icon={link.icon}
            href={link.href}
            name={link.name}
            disabled={link.disabled || (index === links.length - 1 && !activeLast)}
            current={index === links.length - 1}
            linkComponent={linkComponent}
          />
        ))}
      </MuiBreadcrumbs>
    );

  const renderMoreLinks = () => <MoreLinks links={moreLinks} {...slotProps?.moreLinks} />;

  return (
    <BreadcrumbsRoot sx={sx} {...other}>
      <BreadcrumbsContainer {...slotProps?.container}>
        <BreadcrumbsContent {...slotProps?.content}>
          {(heading || backHref) && renderHeading()}
          {(!!trail.length || slots?.breadcrumbs) && renderLinks()}
        </BreadcrumbsContent>
        {action}
      </BreadcrumbsContainer>

      {!!moreLinks?.length && renderMoreLinks()}
    </BreadcrumbsRoot>
  );
}
