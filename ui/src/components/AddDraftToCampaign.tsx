import type { ReactElement } from 'react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useApiFetch } from '../auth/useApiFetch';
import { createSocialPost, listAllCampaigns } from '../api/campaigns';
import { campaignPlatformFor } from '../lib/socialPosts';

interface Props {
  // The social post as it reads now.
  text: string;
  // The platform it was written for, in Compose's terms.
  platform: string;
  disabled?: boolean;
}

// Files a social post written in Compose as a draft on a campaign. It lands
// on the campaign's Promotion tab and in its sponsor review, and takes its
// live URL there once it is posted.
export default function AddDraftToCampaign({ text, platform, disabled }: Props): ReactElement | null {
  const apiFetch = useApiFetch();
  const queryClient = useQueryClient();
  const [campaignId, setCampaignId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The text that was filed, and where. Edits after that can be filed again as another draft.
  const [added, setAdded] = useState<{ campaignId: string; name: string; text: string } | null>(null);

  const { data } = useQuery({
    queryKey: ['campaigns', 'picker'],
    queryFn: () => listAllCampaigns(apiFetch),
  });
  // A finished campaign takes no more posts.
  const open = (data?.campaigns ?? []).filter((c) => c.status !== 'completed');
  if (open.length === 0) return null;

  const add = async (): Promise<void> => {
    const campaign = open.find((c) => c.campaign_id === campaignId);
    if (!campaign || text.trim().length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const campaignPlatform = campaignPlatformFor(platform);
      await createSocialPost(apiFetch, campaign.campaign_id, { text, ...(campaignPlatform && { platform: campaignPlatform }) });
      setAdded({ campaignId: campaign.campaign_id, name: campaign.name, text });
      void queryClient.invalidateQueries({ queryKey: ['campaign', campaign.campaign_id], exact: true });
      void queryClient.invalidateQueries({ queryKey: ['draft-review', campaign.campaign_id] });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const filed = added !== null && added.text === text;
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <select
          className="input w-auto max-w-xs text-sm"
          aria-label="Campaign to add this post to"
          value={campaignId}
          onChange={(e) => setCampaignId(e.target.value)}
          disabled={busy || disabled}
        >
          <option value="">Add to a campaign…</option>
          {open.map((c) => (
            <option key={c.campaign_id} value={c.campaign_id}>{c.name}</option>
          ))}
        </select>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void add()}
          disabled={busy || disabled || !campaignId || text.trim().length === 0 || filed}
        >
          {busy ? 'Adding…' : 'Add as draft'}
        </button>
        {added && (
          <Link to={`/campaigns/${added.campaignId}?tab=promotion`} className="btn-link text-sm">
            {filed ? `Added to ${added.name}. Open it →` : `Open ${added.name} →`}
          </Link>
        )}
      </div>
      {error && <p className="form-error">{error}</p>}
    </div>
  );
}
