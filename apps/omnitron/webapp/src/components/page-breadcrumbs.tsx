import { useEffect } from 'react';
import { useLocation, Link } from 'react-router-dom';
import { useAccess } from 'src/auth/access';
import { consoleRoute } from 'src/routes/navigation';
import { stackHref, workspaceHref } from 'src/routes/workspace';
import Box from '@mui/material/Box';
import { Breadcrumbs as PrismBreadcrumbs, type BreadcrumbsProps } from '@omnitron-dev/prism/components/breadcrumbs';

/** Prism renders the current page once, with its ancestors above the title. */
export function Breadcrumbs({
  heading,
  links = [],
  backHref,
  sx,
  active = true,
  action,
  ...props
}: BreadcrumbsProps & { active?: boolean }) {
  const title = heading || links.at(-1)?.name || 'Console';
  const { pathname, search } = useLocation();
  const route = consoleRoute(pathname, search);
  const { project, stackDetail } = route;
  const stack = route.invalid ? null : route.stack;
  const { can } = useAccess();
  const overview = can('OmnitronDaemon.status');
  const here = pathname + search;
  const crumb = (name: string, href?: string) => ({ name, ...(href && href !== here && { href }) });
  const scopedTitle = [...new Set([title, stack, project, 'Omnitron'].filter(Boolean))].join(' · ');
  const navigation: NonNullable<BreadcrumbsProps['links']> = [];
  if (project || route.invalid || route.pagePath !== '/') {
    navigation.push(crumb('Console', overview ? '/' : undefined));
  }
  if (project) {
    const atProjectRoot = !route.invalid && route.pagePath === '/' && !stack;
    navigation.push(crumb(project, overview && !atProjectRoot ? workspaceHref({ project, stack: null }) : undefined));
    if (stack && !stackDetail) {
      const href = can('OmnitronProject.listStacks') ? stackHref(project, stack)
        : overview ? workspaceHref({ project, stack }) : undefined;
      navigation.push(crumb(stack, href));
    }
  }
  navigation.push(...(links.length ? links : [{ name: title }]));
  if (backHref && !navigation.some((link) => link.href === backHref)) {
    navigation.splice(navigation.length - 1, 0, { name: 'Back', href: backHref });
  }
  useEffect(() => {
    if (active) document.title = scopedTitle;
  }, [scopedTitle, active]);
  return (
    <Box data-keyboard-region="Page tools" tabIndex={-1} sx={{ minWidth: 0, flexShrink: 0 }}>
      <PrismBreadcrumbs
        {...props}
        heading={title}
        slotProps={{
          ...props.slotProps,
          breadcrumbs: { 'aria-label': 'Breadcrumb', ...props.slotProps?.breadcrumbs },
          content: {
            ...props.slotProps?.content,
            style: { flexDirection: 'column-reverse', gap: 2, ...props.slotProps?.content?.style },
          },
        }}
        links={navigation}
        linkComponent={Link}
        action={
          action ? (
            <Box sx={{ minWidth: 0, maxWidth: '100%', '& > .MuiStack-root': { flexWrap: 'wrap' } }}>{action}</Box>
          ) : undefined
        }
        sx={[
          {
            minWidth: 0,
            '& h1': { fontSize: { xs: '1.125rem', sm: '1.375rem' }, fontWeight: 600, lineHeight: 1.3 },
            '& .MuiBreadcrumbs-ol': { rowGap: 0.25 },
            '& .MuiBreadcrumbs-li > *': { fontSize: '0.75rem', lineHeight: 1.5 },
          },
          ...(Array.isArray(sx) ? sx : [sx]),
        ]}
      />
    </Box>
  );
}
