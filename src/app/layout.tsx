import type { Metadata, Viewport } from 'next';
import { IBM_Plex_Mono, IBM_Plex_Sans } from 'next/font/google';
import type { ReactNode } from 'react';
import './globals.css';

const plexSans = IBM_Plex_Sans({ subsets: ['latin'], weight: ['400', '500', '600'], variable: '--font-plex-sans', display: 'swap' });
const plexMono = IBM_Plex_Mono({ subsets: ['latin'], weight: ['400', '500'], variable: '--font-plex-mono', display: 'swap' });

const SITE_URL = 'https://world-trace.vercel.app';

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: 'WORLDTRACE — The world, in real time.',
  description:
    'A global live intelligence atlas that shows only what its sources actually report: public cameras, aircraft, ships, hazards, news, weather, air quality, and space feeds with explicit source attribution.',
  applicationName: 'WORLDTRACE',
  authors: [{ name: 'Teja Priyan', url: 'https://github.com/TejaPriyan' }],
  alternates: { canonical: '/' },
  openGraph: {
    type: 'website',
    url: SITE_URL,
    siteName: 'WORLDTRACE',
    title: 'WORLDTRACE — Global Live Intelligence Atlas',
    description:
      'Real-time geospatial atlas combining public cameras, aircraft, ships, earthquakes, wildfires, news, weather, air quality, and space feeds with explicit source attribution.',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'WORLDTRACE — Global Live Intelligence Atlas',
    description:
      'Explore live public cameras, flights, ships, hazards, weather, air quality, and space feeds on an attributed MapLibre GL atlas.',
  },
  robots: { index: true, follow: true },
};

const JSON_LD = {
  '@context': 'https://schema.org',
  '@type': 'WebApplication',
  name: 'WORLDTRACE',
  description:
    'Global live intelligence atlas combining public cameras, aircraft, ships, hazards, news, weather, air quality, and space feeds with explicit source attribution.',
  url: `${SITE_URL}/`,
  applicationCategory: 'ReferenceApplication',
  operatingSystem: 'Any',
  author: {
    '@type': 'Person',
    name: 'Teja Priyan',
    url: 'https://github.com/TejaPriyan',
  },
  codeRepository: 'https://github.com/TejaPriyan/World-Trace',
  offers: {
    '@type': 'Offer',
    price: '0',
    priceCurrency: 'USD',
  },
};

export const viewport: Viewport = {
  themeColor: '#0e1217',
  colorScheme: 'dark',
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${plexSans.variable} ${plexMono.variable}`}>
      <body>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(JSON_LD) }}
        />
        {children}
      </body>
    </html>
  );
}
