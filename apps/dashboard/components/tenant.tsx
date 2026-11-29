'use client';

import { createContext, useContext } from 'react';

const Tenant = createContext('');

/** Remembers whose page this is, so that its forms can say so. */
export function TenantProvider({ id, children }: { id: string; children: React.ReactNode }) {
  return <Tenant.Provider value={id}>{children}</Tenant.Provider>;
}

/**
 * Part of every form that changes something. A browser has one session: whoever signs in to
 * another business in another tab would otherwise act on that one from this page.
 */
export function TenantField() {
  return <input type="hidden" name="tenant" value={useContext(Tenant)} />;
}
