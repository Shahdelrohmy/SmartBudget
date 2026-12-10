import {
  ArrowDownRight,
  ArrowUpRight,
  Bot,
  LayoutDashboard,
  PiggyBank,
  Settings,
  ShieldCheck,
} from 'lucide-react';

export const NAV_ITEMS = [
  { to: '/', label: 'Dashboard', icon: LayoutDashboard, end: true },
  { to: '/expenses', label: 'Expenses', icon: ArrowDownRight },
  { to: '/income', label: 'Income', icon: ArrowUpRight },
  { to: '/savings', label: 'Savings', icon: PiggyBank },
  { to: '/agent', label: 'Agent', icon: Bot },
];

export const SECONDARY_NAV = [
  { to: '/settings', label: 'Settings', icon: Settings },
];

/** Shown only to admins (the API enforces it as well). */
export const ADMIN_NAV = [{ to: '/admin', label: 'Admin', icon: ShieldCheck }];
