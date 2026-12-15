import { useCallback, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useApiFetch } from '../auth/useApiFetch';
import { listAllVendors } from '../api/vendors';
import type { Campaign, Vendor } from '../api/types';

// Names the sponsor behind a campaign: the linked sponsor record when there
// is one, else the name typed on the campaign. Best-effort, so a failed
// sponsor load falls back to the typed name instead of failing the screen.
export function useSponsorName(): (campaign: Pick<Campaign, 'vendor_id' | 'sponsor'>) => string | null {
  const apiFetch = useApiFetch();
  const { data } = useQuery({
    queryKey: ['vendors', { bestEffort: true }],
    queryFn: () => listAllVendors(apiFetch).catch(() => ({ vendors: [] as Vendor[] })),
  });
  const names = useMemo(
    () => new Map((data?.vendors ?? []).map((v) => [v.vendor_id, v.name])),
    [data],
  );
  return useCallback(
    (campaign) => (campaign.vendor_id ? names.get(campaign.vendor_id) : undefined) ?? campaign.sponsor ?? null,
    [names],
  );
}
