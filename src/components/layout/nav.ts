import type { ComponentType, SVGProps } from 'react';
import {
  IconBag,
  IconBoxes,
  IconCashRegister,
  IconChart,
  IconClipboard,
  IconCoupon,
  IconDebt,
  IconGauge,
  IconHistory,
  IconHourglass,
  IconImage,
  IconMegaphone,
  IconQueue,
  IconReceipt,
  IconShip,
  IconStore,
  IconTag,
  IconUserCircle,
  IconUsers,
  IconWallet,
} from '@/components/ui/Icons';

/** Sidebar sections. Ten flat links were hard to scan; three groups are not. */
export type NavSection = 'daily' | 'stock' | 'admin';

export const SECTION_LABEL: Record<NavSection, string> = {
  daily: 'العمل اليومي',
  stock: 'البضاعة',
  admin: 'الإدارة',
};

export interface NavItem {
  href: string;
  label: string;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  section: NavSection;
  /** Owner-only routes are hidden from employees and blocked by the route guard. */
  ownerOnly?: boolean;
  /** Reachable, titled and guarded, but not listed in the menus. */
  hidden?: boolean;
}

export const NAV: NavItem[] = [
  { href: '/dashboard', label: 'الرئيسية', icon: IconGauge, section: 'daily' },
  { href: '/sell', label: 'بيع', icon: IconTag, section: 'daily' },
  { href: '/sales', label: 'المبيعات', icon: IconReceipt, section: 'daily' },
  { href: '/orders', label: 'طلبات الموقع', icon: IconBag, section: 'daily' },
  { href: '/debts', label: 'الديون', icon: IconDebt, section: 'daily' },
  { href: '/close', label: 'تقفيل اليوم', icon: IconCashRegister, section: 'daily' },
  { href: '/customers', label: 'العملاء', icon: IconUserCircle, section: 'daily' },
  { href: '/campaigns', label: 'حملات واتساب', icon: IconMegaphone, section: 'daily', ownerOnly: true },
  { href: '/offers', label: 'العروض والكوبونات', icon: IconCoupon, section: 'daily', ownerOnly: true },
  { href: '/storefront', label: 'واجهة المتجر', icon: IconImage, section: 'daily', ownerOnly: true },
  { href: '/social', label: 'منشورات فيسبوك', icon: IconMegaphone, section: 'daily', ownerOnly: true },

  { href: '/inventory', label: 'المخزون', icon: IconBoxes, section: 'stock' },
  { href: '/shipments', label: 'الشحنات', icon: IconShip, section: 'stock' },
  { href: '/transfers', label: 'تحويلات الفروع', icon: IconShip, section: 'stock' },
  { href: '/stocktake', label: 'جرد المخزون', icon: IconClipboard, section: 'stock' },
  { href: '/waiting', label: 'منتظرين التوفير', icon: IconHourglass, section: 'stock' },

  { href: '/expenses', label: 'المصروفات', icon: IconWallet, section: 'admin' },
  { href: '/reports', label: 'التقارير', icon: IconChart, section: 'admin', ownerOnly: true },
  { href: '/activity', label: 'سجل النشاط', icon: IconHistory, section: 'admin', ownerOnly: true },
  { href: '/team', label: 'الفريق', icon: IconUsers, section: 'admin', ownerOnly: true },
  { href: '/settings', label: 'إعدادات المتجر', icon: IconStore, section: 'admin', ownerOnly: true },
  { href: '/backup', label: 'نسخة احتياطية', icon: IconHistory, section: 'admin', ownerOnly: true },

  { href: '/sync', label: 'عمليات بدون شبكة', icon: IconQueue, section: 'admin', hidden: true },
  { href: '/migrate', label: 'نقل المتجر', icon: IconStore, section: 'admin', ownerOnly: true, hidden: true },
  { href: '/inventory-migration', label: 'ترحيل مخزون الأبيض', icon: IconBoxes, section: 'admin', ownerOnly: true },
  { href: '/branch-data-migration', label: 'فحص بيانات الفروع', icon: IconClipboard, section: 'admin', ownerOnly: true, hidden: true },
  { href: '/branch-pricing', label: 'أسعار الفروع', icon: IconStore, section: 'admin', ownerOnly: true },
  { href: '/branch-inventory', label: 'مخزون الفروع', icon: IconBoxes, section: 'stock', ownerOnly: true },
];

export const SECTION_ORDER: NavSection[] = ['daily', 'stock', 'admin'];

/** Routes an employee must never reach, enforced in the app shell guard. */
export const OWNER_ONLY_ROUTES = NAV.filter((n) => n.ownerOnly).map((n) => n.href);

export function visibleNav(isOwner: boolean): NavItem[] {
  return NAV.filter((n) => !n.hidden && (isOwner || !n.ownerOnly));
}

/**
 * The phone's bottom bar, either side of the sell button: the four screens
 * opened dozens of times a day. Everything else is one tap away in "More".
 */
export const MOBILE_TABS = ['/dashboard', '/sales', '/inventory', '/debts'] as const;

export function navItemFor(pathname: string): NavItem | undefined {
  return NAV.find((n) => pathname === n.href || pathname.startsWith(`${n.href}/`));
}
