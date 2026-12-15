import type { ReactElement } from 'react';
import { Link, Outlet, useLocation, useNavigate } from 'react-router-dom';
import {
  AppNav,
  readySetCloudServices,
  type AppNavItem,
  type AppNavLinkProps,
  type AppTheme,
} from '@readysetcloud/ui';
import { useAuth } from './auth/useAuth';
import { navIcons } from './components/NavIcons';
import ChatWidget from './components/ChatWidget';

// Route the shared navbar's in-app links through react-router so
// navigation stays client-side (no full-page reload). External links in
// the app launcher fall back to a plain anchor automatically.
function RouterLink({ href, children, ...rest }: AppNavLinkProps): ReactElement {
  return (
    <Link to={href} {...rest}>
      {children}
    </Link>
  );
}

// AppNav persists nothing itself, so we seed the initial theme from the
// same key index.html reads for its anti-flash script, and write back on
// change. Values are the package's AppTheme ('light' | 'dark' | 'system').
const THEME_KEY = 'booked-theme';

function readStoredTheme(): AppTheme {
  const stored = typeof window !== 'undefined' ? window.localStorage.getItem(THEME_KEY) : null;
  return stored === 'light' || stored === 'dark' || stored === 'system' ? stored : 'system';
}

// Side-rail nav, grouped by the job each screen serves. `section` groups
// consecutive items under a heading; Home sits above the groups.
//
// Content is what you publish and when. Writing holds the tools that help
// you draft it. Sponsorships is the paid work: the campaigns, who pays for
// them, what they earn, how their posts perform, and the kit that sells the
// next one.
const NAV: ReadonlyArray<{ label: string; to: string; section?: string }> = [
  { label: 'Home', to: '/' },
  { label: 'Content', to: '/content', section: 'Content' },
  { label: 'Calendar', to: '/calendar', section: 'Content' },
  { label: 'Content Radar', to: '/content-radar', section: 'Writing' },
  { label: 'Compose', to: '/compose', section: 'Writing' },
  { label: 'Voice', to: '/voice', section: 'Writing' },
  { label: 'Campaigns', to: '/campaigns', section: 'Sponsorships' },
  { label: 'Sponsors', to: '/vendors', section: 'Sponsorships' },
  { label: 'Revenue', to: '/revenue', section: 'Sponsorships' },
  { label: 'Insights', to: '/insights', section: 'Sponsorships' },
  { label: 'Media kit', to: '/media-kit', section: 'Sponsorships' },
  { label: 'Settings', to: '/settings', section: 'Account' },
];

export default function App(): ReactElement {
  const { user, isAuthenticated, signOut } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  const handleSignOut = (): void => {
    void signOut().then(() => navigate('/signin', { replace: true }));
  };

  const navItems: AppNavItem[] = NAV.map((item) => ({
    id: item.to,
    label: item.label,
    href: item.to,
    section: item.section,
    icon: navIcons[item.to],
    // Keep the section active for nested routes too (e.g. a campaign
    // detail page keeps "Campaigns" highlighted). Home matches exactly.
    active:
      location.pathname === item.to ||
      (item.to !== '/' && location.pathname.startsWith(`${item.to}/`)),
  }));

  const displayName = user
    ? [user.firstName, user.lastName].filter(Boolean).join(' ') || undefined
    : undefined;

  return (
    <div className="min-h-screen flex flex-col min-[641px]:flex-row">
      <AppNav
        appName="Booked"
        currentServiceId="booked"
        homeHref="/"
        layout="side"
        linkComponent={RouterLink}
        navItems={navItems}
        services={readySetCloudServices}
        authState={isAuthenticated ? 'authenticated' : 'anonymous'}
        user={user ? { name: displayName, email: user.email || user.username } : undefined}
        onProfileClick={() => navigate('/profile')}
        onSignOut={handleSignOut}
        defaultTheme={readStoredTheme()}
        onThemeChange={(theme) => window.localStorage.setItem(THEME_KEY, theme)}
        // Keep the rail pinned while the content column scrolls (desktop
        // only; below 641px the rail becomes a collapsible top bar).
        className="min-[641px]:sticky min-[641px]:top-0 min-[641px]:h-screen min-[641px]:self-start min-[641px]:overflow-y-auto"
      />
      <main className="flex-1 min-w-0 px-4 sm:px-6 lg:px-8 py-6">
        <Outlet />
      </main>
      {/* App-wide blog assistant. Lives in the shell so it's reachable from
          every page and its thread survives client-side navigation. */}
      <ChatWidget />
    </div>
  );
}
