import type { Metadata } from 'next';
import { headers } from 'next/headers';

export const metadata: Metadata = {
  title: 'Perfume shop',
  description: 'Genuine designer perfumes.',
};

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  // Reading request headers makes every page dynamically rendered, which the
  // per-request CSP nonce in proxy.ts requires.
  await headers();
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
