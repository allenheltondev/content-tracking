import type { ReactElement } from 'react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useApiFetch, ApiError } from '../auth/useApiFetch';
import { createCampaign, listCampaigns } from '../api/campaigns';
import type { CampaignStatus, CreateCampaignRequest } from '../api/types';
import Modal from '../components/Modal';
import CreateCampaignForm from '../components/CreateCampaignForm';
import PageHeader from '../components/PageHeader';
import UploadBriefButton from '../components/UploadBriefButton';
import { daysUntil, formatMoney, formatShortDate, titleCase } from '../lib/format';
import { useSponsorName } from '../lib/useSponsorName';

type StatusFilter = 'all' | CampaignStatus;
const STATUS_FILTERS: StatusFilter[] = ['all', 'draft', 'active', 'monitoring', 'completed'];

export default function Campaigns(): ReactElement {
  const apiFetch = useApiFetch();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const sponsorName = useSponsorName();
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [modalOpen, setModalOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  const filters = statusFilter === 'all' ? {} : { status: statusFilter };
  const { data, error: queryError, hasNextPage, isFetchingNextPage, fetchNextPage } = useInfiniteQuery({
    queryKey: ['campaigns', filters],
    queryFn: ({ pageParam }) => listCampaigns(apiFetch, { ...filters, startKey: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextStartKey,
  });
  const campaigns = data?.pages.flatMap((p) => p.campaigns) ?? null;
  const error = queryError ? (queryError as Error).message : null;

  const handleCreate = async (payload: CreateCampaignRequest): Promise<void> => {
    setBusy(true);
    setServerError(null);
    try {
      const created = await createCampaign(apiFetch, payload);
      void queryClient.invalidateQueries({ queryKey: ['campaigns'] });
      // A new campaign comes with a draft piece of content.
      void queryClient.invalidateQueries({ queryKey: ['content'] });
      navigate(`/campaigns/${created.campaign_id}?tab=brief`);
    } catch (err) {
      setServerError(err instanceof ApiError ? err.message : (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-6">
      <PageHeader
        title="Campaigns"
        description="Paid work for a sponsor: the brief, the deliverable, its promotion and the payout."
        actions={
          <>
            <UploadBriefButton className="btn btn-secondary" />
            <button type="button" className="btn btn-primary" onClick={() => setModalOpen(true)}>
              New campaign
            </button>
          </>
        }
      />

      <div className="flex flex-wrap gap-1" role="group" aria-label="Status">
        {STATUS_FILTERS.map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => setStatusFilter(s)}
            aria-pressed={statusFilter === s}
            className={`px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${
              statusFilter === s
                ? 'bg-primary-100 text-primary-700'
                : 'text-muted-foreground hover:bg-muted hover:text-foreground'
            }`}
          >
            {titleCase(s)}
          </button>
        ))}
      </div>

      {error && <p className="form-error">{error}</p>}
      {campaigns === null && !error && <p className="text-muted-foreground">Loading...</p>}
      {campaigns && campaigns.length === 0 && (
        <div className="card card-body text-center py-12 text-muted-foreground">
          <p className="text-foreground font-medium">
            {statusFilter === 'all' ? 'No campaigns yet' : `No ${statusFilter} campaigns`}
          </p>
          {statusFilter === 'all' && (
            <p className="text-sm mt-1">Upload a sponsor brief, or start one with New campaign.</p>
          )}
        </div>
      )}
      {campaigns && campaigns.length > 0 && (
        <div className="overflow-x-auto">
        <table className="data-table">
          <thead>
            <tr>
              <th>Campaign</th>
              <th>Sponsor</th>
              <th>Status</th>
              <th>Due</th>
              <th className="text-right">Payout</th>
            </tr>
          </thead>
          <tbody>
            {campaigns.map((c) => (
              <tr key={c.campaign_id}>
                <td>
                  <Link to={`/campaigns/${c.campaign_id}`} className="text-primary-600 hover:underline">
                    {c.name}
                  </Link>
                </td>
                <td className="text-muted-foreground">
                  {c.vendor_id ? (
                    <Link to={`/vendors/${c.vendor_id}`} className="hover:underline">
                      {sponsorName(c) ?? c.vendor_id}
                    </Link>
                  ) : (
                    (c.sponsor ?? '-')
                  )}
                </td>
                <td>
                  <span className={`status-pill status-${c.status}`}>{titleCase(c.status)}</span>
                </td>
                <td className="text-muted-foreground">
                  {c.endDate ? formatShortDate(c.endDate) : '-'}
                  {c.endDate && c.status !== 'completed' && c.status !== 'monitoring' && daysUntil(c.endDate) < 0 && (
                    <span className="ml-2 text-error-600">{Math.abs(daysUntil(c.endDate))}d overdue</span>
                  )}
                </td>
                <td className="text-right tabular-nums">
                  {c.payout ? (
                    <>
                      {formatMoney(c.payout.amount, c.payout.currency)}
                      <span className={`ml-2 text-xs ${c.payout.paid ? 'text-success-700' : 'text-warning-700'}`}>
                        {c.payout.paid ? 'Paid' : 'Unpaid'}
                      </span>
                    </>
                  ) : (
                    <span className="text-muted-foreground">-</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      )}
      {hasNextPage && (
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => void fetchNextPage()}
          disabled={isFetchingNextPage}
        >
          {isFetchingNextPage ? 'Loading…' : 'Load more'}
        </button>
      )}

      <Modal
        open={modalOpen}
        title="New campaign"
        onClose={() => {
          if (!busy) {
            setModalOpen(false);
            setServerError(null);
          }
        }}
      >
        <CreateCampaignForm
          busy={busy}
          serverError={serverError}
          onSubmit={(p) => void handleCreate(p)}
          onCancel={() => {
            setModalOpen(false);
            setServerError(null);
          }}
        />
      </Modal>
    </section>
  );
}
