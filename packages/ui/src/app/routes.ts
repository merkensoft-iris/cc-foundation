/**
 * The screens of 09 P1-11 and P2-01, and where a `commandcenter://` deep link opens
 * (04 §4.3 rule 3). From P2-01 a confirmation link opens the Confirmations screen (owner
 * decision Q3, 10 Nov 2026); a link for a pending Tier H intent is caught by main first and
 * brings its confirm window to the front instead (04 §4.3 rule 4, C-04-12).
 */
import type { AppRoute, Route, ScreenName } from '@cc/ui-sdk/v1';

export type { AppRoute, ItemsTab, ScreenName, SettingsSection } from '@cc/ui-sdk/v1';

/** The default UI's navigation, in its order. */
export const NAV: readonly { readonly screen: ScreenName; readonly label: string }[] = [
  { screen: 'home', label: 'Home' },
  { screen: 'items', label: 'Items' },
  { screen: 'decisions', label: 'Decisions' },
  { screen: 'issues', label: 'Issues and risks' },
  { screen: 'meetings', label: 'Meetings' },
  { screen: 'scorecard', label: 'Scorecard' },
  { screen: 'confirmations', label: 'Confirmations' },
  { screen: 'settings', label: 'Settings' },
];

/** The screen a deep link opens. Main has parsed and checked the link first. */
export function routeOfLink(route: Route): AppRoute {
  switch (route.kind) {
    case 'home':
      return { screen: 'home' };
    case 'items':
      return { screen: 'items', ref: route.target };
    case 'meeting':
      return { screen: 'meetings', ref: route.target };
    case 'confirmations':
      return { screen: 'confirmations', id: route.target };
    case 'requests':
      return { screen: 'home', request: route.target };
  }
}
