import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import './globals.css';
import { fetchLogo } from '@/lib/store/server';
import { ThemeProvider } from '@/components/providers/ThemeProvider';
import { ToastProvider } from '@/components/providers/ToastProvider';
import { ServiceWorkerRegistrar } from '@/components/pwa/ServiceWorkerRegistrar';

const BASE_METADATA: Metadata = {
  robots: { index: false, follow: false },
  title: 'Mtozero Shop — إدارة المخزون والمبيعات',
  description: 'نظام إدارة مخزون ومبيعات متجر Mtozero Shop — الأبيض، شمال كردفان.',
  manifest: '/manifest.json',
  applicationName: 'Mtozero Shop',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'default',
    title: 'Mtozero',
  },
  icons: {
    icon: [{ url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
    apple: [{ url: '/icons/icon-192.png', sizes: '192x192' }],
  },
  formatDetection: { telephone: false },
  other: {
    'mobile-web-app-capable': 'yes',
  },
};

export async function generateMetadata(): Promise<Metadata> {
  const logo = await fetchLogo();
  if (!logo) return BASE_METADATA;
  const v = `?v=${logo.hash}`;
  return {
    ...BASE_METADATA,
    icons: {
      icon: [
        { url: `/brand/icon/48${v}`, sizes: '48x48', type: 'image/png' },
        { url: `/brand/icon/192${v}`, sizes: '192x192', type: 'image/png' },
      ],
      shortcut: [{ url: `/brand/icon/48${v}` }],
      apple: [{ url: `/brand/icon/180${v}`, sizes: '180x180' }],
    },
  };
}

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  viewportFit: 'cover',
  themeColor: '#F3EFE6',
};

const THEME_BOOTSTRAP = `(function(){try{if(localStorage.getItem('mtozero-theme-v2')==='dark'){var r=document.documentElement;r.classList.add('dark');r.style.colorScheme='dark';var m=document.querySelector('meta[name="theme-color"]');if(m)m.setAttribute('content','#0F0D0B');}}catch(e){}})();`;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="ar" dir="rtl" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP }} />
      </head>
      <body className="font-sans">
        <ThemeProvider>
          <ToastProvider>
            {children}
          </ToastProvider>
        </ThemeProvider>
        <ServiceWorkerRegistrar />
      </body>
    </html>
  );
}
