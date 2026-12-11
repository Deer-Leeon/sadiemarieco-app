'use client';

/**
 * ClientProfileModal — the in-app CRM drill-down rendered inside
 * AppointmentModal's shell. Owns its own internal view state
 * ('overview' | 'appointments' | 'pictures' | 'edit_info') and
 * fetches the canonical client record on mount via POST /api/admin/clients
 * (first-touch lock-in: creates the row if it didn't exist).
 *
 * Why a single component with internal views rather than a router:
 *   * The whole flow lives inside a modal — we don't want URL state
 *     for this. The admin lands here from the appointment modal and
 *     the modal closing should drop them straight back to whatever
 *     calendar view they were on.
 *   * Internal views keep the "← Back" affordance trivial: every
 *     non-overview view bounces to 'overview' with one setState.
 *
 * Lifecycle:
 *   1. Mount → POST /api/admin/clients with the appointment's
 *      client_phone (+ best-effort name/email). Server returns the
 *      existing or freshly-created Client.
 *   2. View switch → fetch lazily. Photos and appointments aren't
 *      loaded until the admin opens those views. Refreshing the
 *      profile after an edit only re-fetches the client record.
 *
 * Premium aesthetic discipline:
 *   - cream (#FAF9F6) page background, stone borders, serif headings
 *   - rounded-lg cards with subtle borders
 *   - icons from lucide-react (matches the rest of the admin)
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { format, parseISO } from 'date-fns';
import imageCompression from 'browser-image-compression';
import {
  AlertCircle,
  ArrowLeft,
  Calendar,
  Camera,
  Check,
  ChevronRight,
  ChevronDown,
  ClipboardCheck,
  CreditCard,
  Flag,
  Loader2,
  Mail,
  MessageSquare,
  Pencil,
  Phone,
  Pin,
  Plus,
  Scissors,
  Star,
  Trash2,
  Upload,
  User,
  X,
} from 'lucide-react';

import ClientNotesHistoryModal from './components/ClientNotesHistoryModal';
import ClientSendSmsConfirmModal from './components/ClientSendSmsConfirmModal';
import ClientSmsHistoryModal from './components/ClientSmsHistoryModal';
import ManualBookingModal from './components/ManualBookingModal';
import PastAppointmentsPopup from './components/PastAppointmentsPopup';
import {
  readAdminFetchError,
  userFacingAdminError,
} from './admin-api-error';

import {
  consentDocumentAbsoluteUrl,
  consentDocumentPath,
  consentFormPath,
  isStampedConsentPdfUrl,
} from '@/lib/consent';

import type {
  Appointment,
  Client,
  ClientCrmStats,
  ClientNote,
  ClientPhoto,
  TerminalPaymentSummary,
} from './types';
import AppointmentHistoryList from './AppointmentHistoryList';
import { isAttachedExtra, withPatchedPayments } from '@/lib/appointment-extras';
import { appointmentServiceLabel, clientDisplayName, formatLifetimeSpend } from './helpers';
// Circular import: AppointmentModal imports ClientProfileModal (for the
// "Client" tab) and ClientProfileModal imports AppointmentModal (for
// the stacked "manage this appointment" overlay launched from the
// appointment-history list). Both references are inside component
// bodies (not module-init), so the bundler resolves them lazily on
// first render and the cycle is harmless.
import AppointmentModal from './AppointmentModal';

// ─── PUBLIC TYPES ──────────────────────────────────────────────────────────

/**
 * Common props shared by both entry-point variants.
 *
 * `backLabel` is required (rather than defaulted) so the caller
 * has to explicitly choose what the back button reads as — it's
 * the only visible chrome that telegraphs where the user came
 * from, and a stale default would be worse than a build error.
 */
interface BaseProps {
  /** Restores the previous view (typically by closing this modal). */
  onBack: () => void;
  /** Text on the back affordance, e.g. 'Appointment' or 'Clients'. */
  backLabel: string;
  /** Closes the entire modal (parent's X handler). */
  onClose: () => void;
  /** Fired whenever the in-modal client record is patched (flag clear, edit, etc.). */
  onClientUpdated?: (client: Client) => void;
}

/**
 * "From appointment" entry: the admin drilled in from an
 * appointment row. The modal first-touch-upserts a `clients` row
 * keyed by the appointment's phone so it works even on bookings
 * that predate the CRM.
 */
interface FromAppointmentProps extends BaseProps {
  appointment: Appointment;
  initialClient?: never;
}

/**
 * "From client directory" entry: the admin clicked a row in
 * `/admin/clients`. We already have the canonical Client in hand,
 * so the modal skips the first-touch upsert entirely and seeds
 * state from the supplied row. The bootstrap effect is a no-op in
 * this mode.
 */
interface FromClientProps extends BaseProps {
  initialClient: Client;
  appointment?: never;
}

type Props = FromAppointmentProps | FromClientProps;

type ProfileView = 'overview' | 'appointments' | 'pictures' | 'edit_info';

// ─── ROOT ───────────────────────────────────────────────────────────────────

export default function ClientProfileModal(props: Props) {
  const { onBack, backLabel, onClose, onClientUpdated } = props;
  const appointment = props.appointment;
  const initialClient = props.initialClient;

  const [view, setView] = useState<ProfileView>('overview');

  // The Client record we're working with. When entering from the
  // directory we seed this immediately from `initialClient` and
  // skip the bootstrap roundtrip — the source of truth already
  // exists in props. When entering from an appointment we leave
  // it null until the first-touch POST resolves.
  const [client, setClient] = useState<Client | null>(initialClient ?? null);
  const [clientErr, setClientErr] = useState<string | null>(null);
  const [bootstrapping, setBootstrapping] = useState(
    initialClient ? false : true
  );

  const handleClientPatched = useCallback(
    (next: Client) => {
      setClient(next);
      onClientUpdated?.(next);
    },
    [onClientUpdated]
  );

  // First-touch upsert — appointment-entry only. We POST the
  // appointment's contact info; the API either returns the
  // existing row (if a clients record already exists for this
  // phone) or creates one. Either way we get back a Client we can
  // render. Skipped when `initialClient` was provided.
  useEffect(() => {
    if (!appointment) return; // directory entry — nothing to bootstrap
    let cancelled = false;
    async function bootstrap() {
      // Narrowing for the closure — TypeScript can't see through
      // the outer guard when the effect body re-references the
      // captured variable.
      if (!appointment) return;
      setBootstrapping(true);
      setClientErr(null);
      try {
        const res = await fetch('/api/admin/clients', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            phone: appointment.client_phone || '',
            first_name: appointment.client_first_name || null,
            last_name: appointment.client_last_name || null,
            email: appointment.client_email || null,
          }),
        });
        if (!res.ok) {
          const text = await res.text();
          throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
        }
        const data = (await res.json()) as { client: Client };
        if (!cancelled) {
          setClient(data.client);
          onClientUpdated?.(data.client);
        }
      } catch (err) {
        if (!cancelled) {
          setClientErr(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) setBootstrapping(false);
      }
    }
    bootstrap();
    return () => {
      cancelled = true;
    };
    // appointment.client_phone is the identity — we re-bootstrap only
    // if the parent passes a different appointment, which in practice
    // doesn't happen mid-modal but keeps the effect honest.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    appointment?.client_phone,
    appointment?.client_first_name,
    appointment?.client_last_name,
    appointment?.client_email,
  ]);

  // Header fallback name — only used in the brief bootstrap
  // window when `client` is still null. From the appointment
  // entry we have name fields on the appointment; from the
  // directory we always have `initialClient` so this never
  // shows the fallback.
  const fallbackName = appointment
    ? clientDisplayName(
        appointment.client_first_name,
        appointment.client_last_name
      )
    : clientDisplayName(
        initialClient?.first_name ?? null,
        initialClient?.last_name ?? null
      );

  // Body sub-views need to push a "back" button when they're not at
  // the root. Centralising the header here keeps the chrome
  // consistent — every view sees the same close X in the same place
  // and the same back affordance shape.
  const isRoot = view === 'overview';

  return (
    <>
      <ProfileHeader
        fallbackName={fallbackName}
        client={client}
        view={view}
        onBack={isRoot ? onBack : () => setView('overview')}
        backLabel={isRoot ? backLabel : 'Profile'}
        onClose={onClose}
      />

      <div className="flex-1 overflow-y-auto px-6 py-6">
        {bootstrapping ? (
          <CenteredSpinner label="Loading client…" />
        ) : clientErr ? (
          <InlineError
            message={`Couldn't load client. ${clientErr}`}
            onRetry={() => {
              setView('overview');
              setClient(null);
              setClientErr(null);
              setBootstrapping(true);
              // Re-run the bootstrap effect by toggling state — the
              // effect's deps include appointment fields so we
              // re-trigger by reloading. Simpler: just reload page.
              window.location.reload();
            }}
          />
        ) : client ? (
          <ProfileBody
            view={view}
            client={client}
            onChangeView={setView}
            onClientPatched={handleClientPatched}
          />
        ) : null}
      </div>
    </>
  );
}

// ─── HEADER ─────────────────────────────────────────────────────────────────

function ProfileHeader({
  fallbackName,
  client,
  view,
  onBack,
  backLabel,
  onClose,
}: {
  /**
   * Displayed in the header title while `client` is still null
   * (the brief bootstrap window when entering from an
   * appointment). Once `client` resolves we always prefer its
   * canonical name. Caller is responsible for composing a sensible
   * fallback — see the parent's `fallbackName` derivation.
   */
  fallbackName: string;
  client: Client | null;
  view: ProfileView;
  onBack: () => void;
  backLabel: string;
  onClose: () => void;
}) {
  // Title: while bootstrapping we fall back to the supplied name
  // so the header doesn't flash "Unknown". Subtitle adapts to the
  // current view so the admin always knows where they are.
  const displayName = client
    ? clientDisplayName(client.first_name, client.last_name)
    : fallbackName;

  const subtitle = (
    {
      overview: 'Client profile',
      appointments: 'Appointment history',
      pictures: 'Photo gallery',
      edit_info: 'Edit information',
    } as Record<ProfileView, string>
  )[view];

  return (
    <div className="relative flex items-center justify-between gap-3 border-b border-stone-200 bg-[#FAF9F6] px-6 py-4">
      <div className="flex min-w-0 items-center gap-3">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1.5 rounded-full border border-stone-200 bg-white px-3 py-1.5 text-[11px] font-medium uppercase tracking-[0.16em] text-stone-700 transition-colors hover:bg-stone-100"
        >
          <ArrowLeft className="h-3 w-3" />
          {backLabel}
        </button>
        <div className="min-w-0">
          <p className="text-[10px] font-medium uppercase tracking-[0.28em] text-stone-500">
            {subtitle}
          </p>
          <h2 className="truncate font-serif text-xl text-stone-900">
            {displayName}
          </h2>
        </div>
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label="Close"
        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-stone-500 transition-colors hover:bg-stone-100 hover:text-stone-900"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}

// ─── BODY ROUTER ────────────────────────────────────────────────────────────

function ProfileBody({
  view,
  client,
  onChangeView,
  onClientPatched,
}: {
  view: ProfileView;
  client: Client;
  onChangeView: (v: ProfileView) => void;
  onClientPatched: (c: Client) => void;
}) {
  if (view === 'overview') {
    return (
      <OverviewView
        client={client}
        onChangeView={onChangeView}
        onClientUpdated={onClientPatched}
      />
    );
  }
  if (view === 'appointments') {
    return (
      <AppointmentsView client={client} onClientUpdated={onClientPatched} />
    );
  }
  if (view === 'pictures') {
    return <PicturesView client={client} />;
  }
  if (view === 'edit_info') {
    return (
      <EditInfoView
        client={client}
        onCancel={() => onChangeView('overview')}
        onSaved={(updated) => {
          onClientPatched(updated);
          onChangeView('overview');
        }}
      />
    );
  }
  return null;
}

// ─── OVERVIEW ───────────────────────────────────────────────────────────────

function OverviewView({
  client,
  onChangeView,
  onClientUpdated,
}: {
  client: Client;
  onChangeView: (v: ProfileView) => void;
  onClientUpdated: (c: Client) => void;
}) {
  return (
    <div className="flex flex-col gap-4">
      <IdentityBox client={client} onEdit={() => onChangeView('edit_info')} />
      <DossierSection
        client={client}
        onChangeView={onChangeView}
        onClientUpdated={onClientUpdated}
      />
    </div>
  );
}

function appointmentWithFlag(appointment: Appointment, flag: boolean): Appointment {
  return {
    ...appointment,
    client_no_show_flag: flag,
    extras: appointment.extras?.map((extra) =>
      appointmentWithFlag(extra, flag)
    ),
  };
}

function noteClientFlagUpdate(
  client: Client,
  update: Pick<Client, 'phone' | 'email' | 'no_show_flag'>,
  onClientUpdated: (c: Client) => void,
  patchLists: () => void
) {
  const full = update as Client;
  const next =
    typeof full.id === 'string' && full.id.length > 0
      ? full
      : { ...client, no_show_flag: update.no_show_flag };
  if (update.no_show_flag === false) patchLists();
  onClientUpdated(next);
}

/** Stats + notes + inline history + quick links (single-scroll dossier). */
function DossierSection({
  client,
  onChangeView,
  onClientUpdated,
}: {
  client: Client;
  onChangeView: (v: ProfileView) => void;
  onClientUpdated: (c: Client) => void;
}) {
  const [appts, setAppts] = useState<Appointment[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [openAppointment, setOpenAppointment] = useState<Appointment | null>(
    null
  );
  const [refreshKey, setRefreshKey] = useState(0);
  const [bookingOpen, setBookingOpen] = useState(false);
  const [bookingToast, setBookingToast] = useState<string | null>(null);
  const [smsLogOpen, setSmsLogOpen] = useState(false);
  useEffect(() => {
    if (!bookingToast) return;
    const timer = window.setTimeout(() => setBookingToast(null), 5000);
    return () => window.clearTimeout(timer);
  }, [bookingToast]);
  const [crmStats, setCrmStats] = useState<ClientCrmStats>({
    total_bookings: client.total_bookings,
    lifetime_value: client.lifetime_value,
    has_vaulted_card: client.has_vaulted_card,
    risk_flag: client.risk_flag,
    no_show_count: client.no_show_count,
    no_show_admin_count: client.no_show_admin_count,
    no_show_auto_cancel_count: client.no_show_auto_cancel_count,
    no_show_auto_reschedule_count: client.no_show_auto_reschedule_count,
    late_change_count: client.late_change_count,
    late_change_cancel_count: client.late_change_cancel_count,
    late_change_reschedule_count: client.late_change_reschedule_count,
    no_show_flag: client.no_show_flag,
    no_show_waive_next: client.no_show_waive_next ?? true,
    late_change_waive_next: client.late_change_waive_next ?? true,
    last_booked_at: client.last_booked_at,
  });
  const [dismissError, setDismissError] = useState<string | null>(null);
  const [confirmClearFlag, setConfirmClearFlag] = useState(false);
  const [clearingFlag, setClearingFlag] = useState(false);
  const [waiveError, setWaiveError] = useState<string | null>(null);
  const [confirmFeePass, setConfirmFeePass] = useState<{
    kind: 'no_show' | 'late_change';
    action: 'grant' | 'revoke';
  } | null>(null);
  const [grantingWaive, setGrantingWaive] = useState(false);
  const [reviewFlagError, setReviewFlagError] = useState<string | null>(null);
  const mutatedRef = useRef(false);
  const reviewPatchSeq = useRef(0);
  const clientRef = useRef(client);
  clientRef.current = client;

  const applyClientToCrmStats = useCallback((c: Client) => {
    setCrmStats((prev) => ({
      ...prev,
      no_show_flag: c.no_show_flag ?? prev.no_show_flag,
      no_show_count: c.no_show_count ?? prev.no_show_count,
      no_show_admin_count: c.no_show_admin_count ?? prev.no_show_admin_count,
      no_show_auto_cancel_count:
        c.no_show_auto_cancel_count ?? prev.no_show_auto_cancel_count,
      no_show_auto_reschedule_count:
        c.no_show_auto_reschedule_count ?? prev.no_show_auto_reschedule_count,
      late_change_count: c.late_change_count ?? prev.late_change_count,
      late_change_cancel_count:
        c.late_change_cancel_count ?? prev.late_change_cancel_count,
      late_change_reschedule_count:
        c.late_change_reschedule_count ?? prev.late_change_reschedule_count,
      no_show_waive_next: c.no_show_waive_next ?? prev.no_show_waive_next,
      late_change_waive_next:
        c.late_change_waive_next ?? prev.late_change_waive_next,
    }));
  }, []);

  const dismissNoShowFlag = useCallback(async () => {
    setDismissError(null);
    setClearingFlag(true);
    try {
      const res = await fetch(`/api/admin/clients/${client.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ no_show_flag: false }),
      });
      if (!res.ok) {
        const text = await res.text();
        setDismissError(
          `Could not clear flag (HTTP ${res.status})${text ? `: ${text.slice(0, 120)}` : ''}`
        );
        return;
      }
      const data = (await res.json()) as { client: Client };
      if (data.client) {
        onClientUpdated(data.client);
        applyClientToCrmStats(data.client);
        setConfirmClearFlag(false);
      }
    } catch (err) {
      setDismissError(
        err instanceof Error ? err.message : 'Could not clear no-show flag.'
      );
    } finally {
      setClearingFlag(false);
    }
  }, [client.id, onClientUpdated, applyClientToCrmStats]);

  const setFeePass = useCallback(
    async (kind: 'no_show' | 'late_change', waiveNext: boolean) => {
      setWaiveError(null);
      setGrantingWaive(true);
      try {
        const body =
          kind === 'late_change'
            ? { late_change_waive_next: waiveNext }
            : { no_show_waive_next: waiveNext };
        const res = await fetch(`/api/admin/clients/${client.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          const text = await res.text();
          setWaiveError(
            `Could not ${waiveNext ? 'grant' : 'remove'} free pass (HTTP ${res.status})${text ? `: ${text.slice(0, 120)}` : ''}`
          );
          return;
        }
        const data = (await res.json()) as { client: Client };
        if (data.client) {
          onClientUpdated(data.client);
          applyClientToCrmStats(data.client);
          setConfirmFeePass(null);
        }
      } catch (err) {
        setWaiveError(
          err instanceof Error
            ? err.message
            : waiveNext
              ? 'Could not grant free pass.'
              : 'Could not remove free pass.'
        );
      } finally {
        setGrantingWaive(false);
      }
    },
    [client.id, onClientUpdated, applyClientToCrmStats]
  );

  const patchReviewFlags = useCallback(
    async (body: {
      review_request_pending?: boolean;
      google_review_stars?: number | null;
    }) => {
      setReviewFlagError(null);
      const previous = clientRef.current;
      const starsInPatch = Object.hasOwn(body, 'google_review_stars');
      const nextStars = starsInPatch
        ? (body.google_review_stars ?? null)
        : previous.google_review_stars;
      const recordingReview = typeof nextStars === 'number' && starsInPatch;
      const optimistic: Client = {
        ...previous,
        review_request_pending: recordingReview
          ? false
          : (body.review_request_pending ?? previous.review_request_pending),
        google_review_stars: nextStars,
        google_review_noted: nextStars !== null,
      };
      clientRef.current = optimistic;
      onClientUpdated(optimistic);
      const seq = ++reviewPatchSeq.current;
      try {
        const res = await fetch(`/api/admin/clients/${previous.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (seq !== reviewPatchSeq.current) return;
        if (!res.ok) {
          const text = await res.text();
          clientRef.current = previous;
          onClientUpdated(previous);
          setReviewFlagError(
            `Could not update (HTTP ${res.status})${text ? `: ${text.slice(0, 120)}` : ''}`
          );
          return;
        }
        const data = (await res.json()) as { client: Client };
        if (data.client) {
          clientRef.current = data.client;
          onClientUpdated(data.client);
        }
      } catch (err) {
        if (seq !== reviewPatchSeq.current) return;
        clientRef.current = previous;
        onClientUpdated(previous);
        setReviewFlagError(
          err instanceof Error ? err.message : 'Could not update review settings.'
        );
      }
    },
    [onClientUpdated]
  );

  const refreshClientRecord = useCallback(() => {
    fetch(`/api/admin/clients/${client.id}`)
      .then(async (res) => {
        if (!res.ok) return;
        const data = (await res.json()) as { client: Client };
        if (data.client) onClientUpdated(data.client);
      })
      .catch(() => {
        /* best-effort */
      });
  }, [client.id, onClientUpdated]);

  const refreshClientConsent = useCallback(() => {
    if (client.has_consented) return;
    refreshClientRecord();
  }, [client.has_consented, refreshClientRecord]);

  useEffect(() => {
    if (client.has_consented) return;
    const onFocus = () => refreshClientConsent();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [client.has_consented, refreshClientConsent]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetch(`/api/admin/clients/${client.id}/appointments`)
      .then(async (res) => {
        if (!res.ok) {
          const text = await res.text();
          throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
        }
        return res.json() as Promise<{
          appointments: Appointment[];
          crm_stats: ClientCrmStats;
        }>;
      })
      .then((data) => {
        if (!cancelled) {
          setAppts(data.appointments);
          if (data.crm_stats) setCrmStats(data.crm_stats);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client.id, refreshKey]);

  const handleCloseStacked = () => {
    setOpenAppointment(null);
    if (mutatedRef.current) {
      setRefreshKey((k) => k + 1);
      refreshClientRecord();
      mutatedRef.current = false;
    }
  };

  return (
    <>
      <CrmStatsBar stats={crmStats} />
      <FeeWaivePassesBar
        stats={crmStats}
        waiveError={waiveError}
        confirmFeePass={confirmFeePass}
        grantingWaive={grantingWaive}
        onRequest={(kind, action) => {
          setWaiveError(null);
          setConfirmFeePass({ kind, action });
        }}
        onCancel={() => {
          setConfirmFeePass(null);
          setWaiveError(null);
        }}
        onConfirm={(kind, action) => void setFeePass(kind, action === 'grant')}
      />
      <GoogleReviewSmsBar
        clientId={client.id}
        clientName={clientDisplayName(client.first_name, client.last_name)}
        clientPhone={client.phone}
        pending={Boolean(client.review_request_pending)}
        stars={client.google_review_stars ?? null}
        error={reviewFlagError}
        onTogglePending={(next) =>
          void patchReviewFlags({ review_request_pending: next })
        }
        onChangeStars={(next) =>
          void patchReviewFlags({ google_review_stars: next })
        }
        onReviewSent={() =>
          onClientUpdated({
            ...client,
            review_request_pending: false,
            review_request_last_sent_at: new Date().toISOString(),
          })
        }
      />

      {(crmStats.no_show_flag || client.no_show_flag) && (
        <div
          role="status"
          className="rounded-lg border border-amber-200/80 bg-amber-50/80 px-3.5 py-3"
        >
          <div className="flex items-start gap-3">
            <Flag
              className="mt-0.5 h-4 w-4 shrink-0 text-amber-700"
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-amber-950">
                No-show flag active
              </p>
              <p className="mt-0.5 text-xs leading-relaxed text-amber-900/80">
                Set when a no-show was marked without charging. It also lifts after
                2 show-ups in a row. Clear it when you&apos;ve reviewed — the
                lifetime no-show count stays.
              </p>
              {dismissError && (
                <p className="mt-1.5 text-xs text-rose-700" role="alert">
                  {dismissError}
                </p>
              )}
            </div>
            {!confirmClearFlag && (
              <button
                type="button"
                onClick={() => {
                  setDismissError(null);
                  setConfirmClearFlag(true);
                }}
                className="shrink-0 rounded-md border border-amber-300/80 bg-white px-2.5 py-1 text-[11px] font-medium uppercase tracking-[0.12em] text-amber-900 transition-colors hover:bg-amber-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60"
              >
                Clear flag
              </button>
            )}
          </div>

          {confirmClearFlag && (
            <div className="mt-3 rounded-lg border border-amber-200 bg-white/90 px-3 py-3">
              <p className="text-sm font-medium text-stone-900">
                Clear this flag?
              </p>
              <p className="mt-1 text-xs leading-relaxed text-stone-600">
                They&apos;ll no longer show as flagged on the calendar or
                profile. Their no-show count will not change. A future
                uncharged no-show will flag them again.
              </p>
              <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setConfirmClearFlag(false);
                    setDismissError(null);
                  }}
                  disabled={clearingFlag}
                  className="rounded-full border border-stone-200 bg-white px-3 py-1.5 text-[11px] font-medium uppercase tracking-[0.12em] text-stone-600 transition-colors hover:bg-stone-50 disabled:opacity-50"
                >
                  Keep flag
                </button>
                <button
                  type="button"
                  onClick={() => void dismissNoShowFlag()}
                  disabled={clearingFlag}
                  className="inline-flex items-center gap-1.5 rounded-full border border-amber-800 bg-amber-800 px-3 py-1.5 text-[11px] font-medium uppercase tracking-[0.12em] text-white transition-colors hover:bg-amber-900 disabled:opacity-50"
                >
                  {clearingFlag && (
                    <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                  )}
                  {clearingFlag ? 'Clearing' : 'Yes, clear flag'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      <button
        type="button"
        onClick={() => setBookingOpen(true)}
        className="flex w-full items-center gap-3 rounded-lg border border-stone-200 bg-white px-4 py-3 text-left transition-colors hover:border-stone-300 hover:bg-stone-50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-stone-300"
      >
        <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-stone-900 text-white">
          <Plus className="h-4 w-4" aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[10px] font-medium uppercase tracking-[0.22em] text-stone-500">
            Book appointment
          </span>
          <span className="mt-0.5 block text-sm text-stone-700">
            Choose a service and open time for this client.
          </span>
        </span>
        <ChevronRight className="h-4 w-4 shrink-0 text-stone-400" aria-hidden="true" />
      </button>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <ActionBox
          icon={<Camera className="h-3 w-3" />}
          label="Photo Gallery"
          helper="Lash, brow, and colour reference shots."
          onClick={() => onChangeView('pictures')}
        />
        <ConsentFormActionBox
          client={client}
          onClientUpdated={onClientUpdated}
        />
      </div>

      <PrivateNotesSection clientId={client.id} />

      {loading ? (
        <CenteredSpinner label="Loading history…" />
      ) : error ? (
        <InlineError message={error} />
      ) : (
        <InlineHistoryTable
          appointments={appts ?? []}
          onSelect={setOpenAppointment}
          suspendEscape={Boolean(openAppointment)}
        />
      )}

      <ActionBox
        icon={<MessageSquare className="h-3 w-3" />}
        label="Text history"
        helper="Every text sent to this client, including older messages from Twilio."
        onClick={() => setSmsLogOpen(true)}
        ariaLabel="Open text history for this client"
      />

      <ClientSmsHistoryModal
        clientId={client.id}
        clientName={clientDisplayName(client.first_name, client.last_name)}
        clientPhone={client.phone}
        open={smsLogOpen}
        onClose={() => setSmsLogOpen(false)}
      />

      {openAppointment && (
        <AppointmentModal
          appointment={openAppointment}
          siblingCandidates={appts ?? []}
          onClose={handleCloseStacked}
          onMutated={() => {
            mutatedRef.current = true;
          }}
          onClientUpdated={(update) =>
            noteClientFlagUpdate(client, update, onClientUpdated, () => {
              setCrmStats((prev) => ({ ...prev, no_show_flag: false }));
              setAppts((prev) =>
                prev ? prev.map((a) => appointmentWithFlag(a, false)) : prev
              );
              setOpenAppointment((prev) =>
                prev ? appointmentWithFlag(prev, false) : prev
              );
            })
          }
          onPaymentUpdated={(
            payment: TerminalPaymentSummary | null,
            appointmentIds?: string[],
            payments?: TerminalPaymentSummary[] | null
          ) => {
            mutatedRef.current = true;
            const ids = appointmentIds?.length
              ? appointmentIds
              : [openAppointment.id];
            setOpenAppointment((prev) =>
              prev &&
              (ids.includes(prev.id) ||
                prev.extras?.some((e) => ids.includes(e.id)))
                ? withPatchedPayments(prev, ids, payment, payments)
                : prev
            );
            setAppts((prev) =>
              prev
                ? prev.map((a) =>
                    ids.includes(a.id) ||
                    a.extras?.some((e) => ids.includes(e.id))
                      ? withPatchedPayments(a, ids, payment, payments)
                      : a
                  )
                : prev
            );
          }}
          onExtrasUpdated={(extras, visit) => {
            mutatedRef.current = true;
            const patch = (prev: Appointment) =>
              visit
                ? {
                    ...prev,
                    ...visit,
                    extras: visit.extras ?? extras,
                    extra_count: visit.extra_count ?? extras.length,
                  }
                : { ...prev, extras, extra_count: extras.length };
            setOpenAppointment((prev) => (prev ? patch(prev) : prev));
            setAppts((prev) =>
              prev
                ? prev.map((a) =>
                    a.id === openAppointment.id ? patch(a) : a
                  )
                : prev
            );
          }}
          stacked
          allowClientProfileLink={false}
        />
      )}

      {bookingOpen && (
        <ManualBookingModal
          prefilledClient={client}
          onClose={() => setBookingOpen(false)}
          onSuccess={() => {
            setBookingToast('Appointment booked successfully.');
            setRefreshKey((k) => k + 1);
          }}
        />
      )}

      {bookingToast && (
        <div
          role="status"
          className="fixed top-4 left-1/2 z-90 max-w-md -translate-x-1/2 rounded-full border border-emerald-200 bg-emerald-50 px-5 py-2.5 text-sm text-emerald-900 shadow-lg"
        >
          <div className="flex items-center gap-3">
            <span>{bookingToast}</span>
            <button
              type="button"
              onClick={() => setBookingToast(null)}
              className="text-emerald-700 underline-offset-2 hover:underline"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function GoogleReviewSmsBar({
  clientId,
  clientName,
  clientPhone,
  pending,
  stars,
  error,
  onTogglePending,
  onChangeStars,
  onReviewSent,
}: {
  clientId: string;
  clientName: string;
  clientPhone: string | null;
  pending: boolean;
  stars: number | null;
  error: string | null;
  onTogglePending: (next: boolean) => void;
  onChangeStars: (next: number | null) => void;
  onReviewSent?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  const [draftPending, setDraftPending] = useState(pending);
  const [draftStars, setDraftStars] = useState<number | null>(stars);

  useEffect(() => {
    setDraftPending(pending);
    setDraftStars(stars);
  }, [pending, stars]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  return (
    <>
      <div className="overflow-hidden rounded-lg border border-stone-200 bg-white">
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="w-full px-3.5 py-3 text-left transition-colors hover:bg-stone-50/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-stone-400/60"
        >
          <div className="min-w-0">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2.5">
                <p className="text-sm font-medium text-stone-900">Google reviews</p>
                <GoogleReviewStars value={draftStars} size="sm" />
              </div>
              <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium uppercase tracking-[0.12em] text-stone-500">
                Edit
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              </span>
            </div>
            <div className="mt-3">
              <GoogleReviewStatusRow
                label="Ask after every visit"
                on={draftPending}
              />
            </div>
            {error && (
              <p className="mt-2 text-xs text-rose-700" role="alert">
                {error}
              </p>
            )}
          </div>
        </button>
        {draftStars == null || draftStars < 1 ? (
          <div className="border-t border-stone-100 px-3.5 py-3">
            <button
              type="button"
              onClick={() => setSendOpen(true)}
              className="w-full rounded-md border border-stone-200 bg-stone-50 px-3 py-2 text-left text-xs font-medium text-stone-800 transition-colors hover:border-stone-300 hover:bg-stone-100"
            >
              Send review text
            </button>
          </div>
        ) : null}
      </div>

      {sendOpen ? (
        <ClientSendSmsConfirmModal
          open
          kind="review_request"
          clientId={clientId}
          clientName={clientName}
          clientPhone={clientPhone}
          onClose={() => setSendOpen(false)}
          onSent={() => {
            setDraftPending(false);
            onReviewSent?.();
          }}
        />
      ) : null}

      {open && (
        <div
          className="fixed inset-0 z-100 flex items-end justify-center bg-stone-900/40 p-4 backdrop-blur-sm sm:items-center"
          onClick={() => setOpen(false)}
          role="presentation"
        >
          <div
            className="w-full max-w-md overflow-hidden rounded-2xl border border-stone-200/80 bg-[#FAF9F6] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-labelledby="google-reviews-editor-title"
          >
            <div className="flex items-start justify-between gap-3 border-b border-stone-200/70 px-5 py-4">
              <div>
                <p className="text-[10px] font-medium uppercase tracking-[0.22em] text-stone-500">
                  Client profile
                </p>
                <h2
                  id="google-reviews-editor-title"
                  className="font-serif text-xl text-stone-900"
                >
                  Google reviews
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Close Google review settings"
                className="inline-flex h-9 w-9 items-center justify-center rounded-full text-stone-500 transition-colors hover:bg-stone-100 hover:text-stone-800"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="space-y-4 px-5 py-4">
              <p className="text-xs leading-relaxed text-stone-500">
                Changes save as soon as you tap.
              </p>
              <GoogleReviewSwitchRow
                title="Ask for a Google review after every visit"
                helper="Stays on until they reply REVIEWED, or you save a star rating. Turning it back on clears a REVIEWED reply."
                on={draftPending}
                onToggle={(next) => {
                  setDraftPending(next);
                  onTogglePending(next);
                }}
              />
              <div className="rounded-xl border border-stone-200 bg-white px-3.5 py-3">
                <p className="text-sm font-medium text-stone-900">
                  Google rating
                </p>
                <p className="mt-0.5 text-xs leading-relaxed text-stone-500">
                  Tap how many stars they left. Tap the same star again to
                  clear.
                </p>
                <div className="mt-3">
                  <GoogleReviewStars
                    value={draftStars}
                    size="lg"
                    interactive
                    onChange={(next) => {
                      setDraftStars(next);
                      if (next !== null) setDraftPending(false);
                      onChangeStars(next);
                    }}
                  />
                </div>
              </div>
              {error && (
                <p className="text-xs text-rose-700" role="alert">
                  {error}
                </p>
              )}
            </div>

            <div className="flex justify-end border-t border-stone-200/70 bg-stone-100/40 px-5 py-3">
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="rounded-full border border-stone-900 bg-stone-900 px-4 py-1.5 text-[11px] font-medium uppercase tracking-[0.12em] text-white transition-colors hover:bg-stone-800"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function GoogleReviewStars({
  value,
  size = 'sm',
  interactive = false,
  onChange,
}: {
  value: number | null;
  size?: 'sm' | 'lg';
  interactive?: boolean;
  onChange?: (next: number | null) => void;
}) {
  const count = value ?? 0;
  const dim = size === 'lg' ? 'h-8 w-8' : 'h-4 w-4';
  const label =
    count > 0
      ? `${count} of 5 Google stars`
      : 'No Google rating recorded';

  return (
    <div
      className="inline-flex shrink-0 items-center gap-0.5"
      role={interactive ? 'radiogroup' : 'img'}
      aria-label={label}
    >
      {([1, 2, 3, 4, 5] as const).map((n) => {
        const filled = n <= count;
        const star = (
          <Star
            className={`${dim} ${
              filled
                ? 'fill-[#F4B400] text-[#F4B400]'
                : 'fill-transparent text-stone-300'
            }`}
            strokeWidth={1.5}
            aria-hidden="true"
          />
        );
        if (!interactive) {
          return (
            <span key={n} className="inline-flex">
              {star}
            </span>
          );
        }
        return (
          <button
            key={n}
            type="button"
            role="radio"
            aria-checked={count === n}
            aria-label={`${n} star${n === 1 ? '' : 's'}`}
            onClick={() => onChange?.(count === n ? null : n)}
            className="rounded-sm p-0.5 transition-transform duration-100 hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-stone-400/60"
          >
            {star}
          </button>
        );
      })}
    </div>
  );
}

function GoogleReviewStatusRow({
  label,
  on,
}: {
  label: string;
  on: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-sm text-stone-800">{label}</span>
      <span
        className={
          on
            ? 'rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-emerald-700'
            : 'rounded-full border border-stone-300 bg-stone-100 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-stone-500'
        }
      >
        {on ? 'On' : 'Off'}
      </span>
    </div>
  );
}

function GoogleReviewSwitchRow({
  title,
  helper,
  on,
  onToggle,
}: {
  title: string;
  helper: string;
  on: boolean;
  onToggle: (next: boolean) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-4 rounded-xl border border-stone-200 bg-white px-3.5 py-3">
      <div className="min-w-0">
        <p className="text-sm font-medium text-stone-900">{title}</p>
        <p className="mt-0.5 text-xs leading-relaxed text-stone-500">{helper}</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label={title}
        onClick={() => onToggle(!on)}
        className={`relative mt-0.5 h-7 w-12 shrink-0 rounded-full border transition-colors duration-150 ${
          on
            ? 'border-stone-900 bg-stone-900'
            : 'border-stone-400 bg-stone-300'
        }`}
      >
        <span
          className={`pointer-events-none absolute top-[3px] left-[3px] block h-[22px] w-[22px] rounded-full bg-white shadow-sm transition-transform duration-150 ease-out ${
            on ? 'translate-x-5' : 'translate-x-0'
          }`}
        />
      </button>
    </div>
  );
}

function FeeWaivePassesBar({
  stats,
  waiveError,
  confirmFeePass,
  grantingWaive,
  onRequest,
  onCancel,
  onConfirm,
}: {
  stats: ClientCrmStats;
  waiveError: string | null;
  confirmFeePass: {
    kind: 'no_show' | 'late_change';
    action: 'grant' | 'revoke';
  } | null;
  grantingWaive: boolean;
  onRequest: (
    kind: 'no_show' | 'late_change',
    action: 'grant' | 'revoke'
  ) => void;
  onCancel: () => void;
  onConfirm: (
    kind: 'no_show' | 'late_change',
    action: 'grant' | 'revoke'
  ) => void;
}) {
  const noShowFree = stats.no_show_waive_next ?? true;
  const lateFree = stats.late_change_waive_next ?? true;
  const busy = grantingWaive || confirmFeePass !== null;
  const confirming = confirmFeePass;
  const isRevoke = confirming?.action === 'revoke';
  const feeName =
    confirming?.kind === 'late_change' ? 'Late-Change' : 'no-show';
  const eventName =
    confirming?.kind === 'late_change'
      ? 'late cancel or reschedule'
      : 'no-show';

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <FeeWaivePassCard
          title="No-show fee"
          freeNext={noShowFree}
          busy={busy}
          onGrant={() => onRequest('no_show', 'grant')}
          onRevoke={() => onRequest('no_show', 'revoke')}
        />
        <FeeWaivePassCard
          title="Late-Change fee"
          freeNext={lateFree}
          busy={busy}
          onGrant={() => onRequest('late_change', 'grant')}
          onRevoke={() => onRequest('late_change', 'revoke')}
        />
      </div>
      {waiveError && (
        <p className="text-xs text-rose-700" role="alert">
          {waiveError}
        </p>
      )}
      {confirming && (
        <div className="rounded-lg border border-stone-200 bg-white px-3 py-3">
          <p className="text-sm font-medium text-stone-900">
            {isRevoke ? 'Remove' : 'Grant'} a one-time {feeName} free pass?
          </p>
          <p className="mt-1 text-xs leading-relaxed text-stone-600">
            {isRevoke
              ? `Their next ${eventName} will be charged. They will not get a text about this.`
              : `Their next ${eventName} will not be charged. An SMS will tell them the fee was waived for the next time. After that event, they will be charged again unless you grant another pass.`}
          </p>
          <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              onClick={onCancel}
              disabled={grantingWaive}
              className="rounded-full border border-stone-200 bg-white px-3 py-1.5 text-[11px] font-medium uppercase tracking-[0.12em] text-stone-600 transition-colors hover:bg-stone-50 disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => onConfirm(confirming.kind, confirming.action)}
              disabled={grantingWaive}
              className="inline-flex items-center gap-1.5 rounded-full border border-stone-900 bg-stone-900 px-3 py-1.5 text-[11px] font-medium uppercase tracking-[0.12em] text-white transition-colors hover:bg-stone-800 disabled:opacity-50"
            >
              {grantingWaive && (
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
              )}
              {grantingWaive
                ? isRevoke
                  ? 'Removing'
                  : 'Granting'
                : isRevoke
                  ? 'Yes, remove free pass'
                  : 'Yes, grant free pass'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function FeeWaivePassCard({
  title,
  freeNext,
  busy,
  onGrant,
  onRevoke,
}: {
  title: string;
  freeNext: boolean;
  busy: boolean;
  onGrant: () => void;
  onRevoke: () => void;
}) {
  return (
    <div
      className={`rounded-lg border px-3.5 py-3 ${
        freeNext
          ? 'border-emerald-200/80 bg-emerald-50/70'
          : 'border-amber-200/80 bg-amber-50/80'
      }`}
    >
      <p className="text-[10px] font-medium uppercase tracking-[0.18em] text-stone-500">
        {title}
      </p>
      <p
        className={`mt-1 text-sm font-medium ${
          freeNext ? 'text-emerald-950' : 'text-amber-950'
        }`}
      >
        {freeNext ? 'Next free' : 'Will be charged next'}
      </p>
      <p
        className={`mt-0.5 text-xs leading-relaxed ${
          freeNext ? 'text-emerald-900/75' : 'text-amber-900/80'
        }`}
      >
        {freeNext
          ? 'One-time free pass is active. The next event skips the fee, then they are charged.'
          : 'No free pass. The next event will charge the fee unless you grant another pass.'}
      </p>
      {freeNext ? (
        <button
          type="button"
          onClick={onRevoke}
          disabled={busy}
          className="mt-2 text-xs font-normal text-stone-500 transition-colors hover:text-stone-700 hover:underline focus-visible:outline-none focus-visible:underline disabled:opacity-50"
        >
          Remove free pass
        </button>
      ) : (
        <button
          type="button"
          onClick={onGrant}
          disabled={busy}
          className="mt-2 rounded-md border border-amber-300/80 bg-white px-2.5 py-1 text-[11px] font-medium uppercase tracking-[0.12em] text-amber-900 transition-colors hover:bg-amber-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60 disabled:opacity-50"
        >
          Grant free pass
        </button>
      )}
    </div>
  );
}

function CrmStatsBar({ stats }: { stats: ClientCrmStats }) {
  const noShows = stats.no_show_count ?? 0;
  const lateChanges = stats.late_change_count ?? 0;
  const noShowBreakdown = [
    { label: 'Admin-marked', value: stats.no_show_admin_count ?? 0 },
    { label: 'Under-2h cancels', value: stats.no_show_auto_cancel_count ?? 0 },
    {
      label: 'Under-2h reschedules',
      value: stats.no_show_auto_reschedule_count ?? 0,
    },
  ];
  const lateChangeBreakdown = [
    { label: 'Late cancel', value: stats.late_change_cancel_count ?? 0 },
    { label: 'Late reschedule', value: stats.late_change_reschedule_count ?? 0 },
  ];

  return (
    <div className="grid grid-cols-2 gap-px overflow-visible rounded-lg border border-stone-200 bg-stone-200 sm:grid-cols-3 lg:grid-cols-5">
      <div className="bg-white p-3 text-center">
        <p className="text-[10px] font-medium uppercase tracking-[0.2em] text-stone-500">
          Lifetime spend
        </p>
        <p className="mt-1 font-serif text-lg tabular-nums text-stone-900">
          {formatLifetimeSpend(stats.lifetime_value)}
        </p>
      </div>
      <div className="bg-white p-3 text-center">
        <p className="text-[10px] font-medium uppercase tracking-[0.2em] text-stone-500">
          Bookings
        </p>
        <p className="mt-1 font-serif text-lg tabular-nums text-stone-900">
          {stats.total_bookings}
        </p>
      </div>
      <CrmStatBreakdownTile
        label="No-shows"
        total={noShows}
        emphasize={noShows > 0}
        showAlert={noShows > 0}
        rows={noShowBreakdown}
      />
      <CrmStatBreakdownTile
        label="Late-Change"
        total={lateChanges}
        emphasize={lateChanges > 0}
        rows={lateChangeBreakdown}
      />
      <div className="bg-white p-3 text-center">
        <p className="text-[10px] font-medium uppercase tracking-[0.2em] text-stone-500">
          Card vault
        </p>
        <p className="mt-1 flex items-center justify-center gap-1 text-sm text-stone-800">
          {stats.has_vaulted_card ? (
            <>
              <CreditCard className="h-4 w-4 text-emerald-600" aria-hidden />
              <span>On file</span>
            </>
          ) : (
            <span className="text-stone-400">None</span>
          )}
        </p>
      </div>
    </div>
  );
}

function CrmStatBreakdownTile({
  label,
  total,
  emphasize,
  showAlert = false,
  rows,
}: {
  label: string;
  total: number;
  emphasize: boolean;
  showAlert?: boolean;
  rows: Array<{ label: string; value: number }>;
}) {
  const summary = rows.map((r) => `${r.label}: ${r.value}`).join('. ');

  return (
    <div className="group relative bg-white p-3 text-center">
      <p className="text-[10px] font-medium uppercase tracking-[0.2em] text-stone-500">
        {label}
      </p>
      <p
        className={`mt-1 flex cursor-help items-center justify-center gap-1 font-serif text-lg tabular-nums ${
          emphasize ? 'text-amber-800' : 'text-stone-900'
        }`}
        tabIndex={0}
        aria-label={`${label} ${total}. ${summary}`}
      >
        {showAlert && (
          <AlertCircle className="h-4 w-4 text-amber-600" aria-hidden />
        )}
        <span>{total}</span>
      </p>
      <div
        role="tooltip"
        className="pointer-events-none absolute left-1/2 top-full z-30 mt-1 w-max min-w-[11rem] -translate-x-1/2 rounded-md border border-stone-200 bg-white px-3 py-2 text-left opacity-0 shadow-md transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100"
      >
        <p className="mb-1.5 text-[10px] font-medium uppercase tracking-[0.16em] text-stone-500">
          Breakdown
        </p>
        <ul className="space-y-1">
          {rows.map((row) => (
            <li
              key={row.label}
              className="flex items-baseline justify-between gap-4 text-xs text-stone-700"
            >
              <span>{row.label}</span>
              <span className="font-medium tabular-nums text-stone-900">
                {row.value}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function latestNoteByCreatedAt(notes: ClientNote[]): ClientNote | null {
  if (notes.length === 0) return null;
  return [...notes].sort(
    (a, b) =>
      new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
  )[0]!;
}

function PrivateNotesSection({ clientId }: { clientId: string }) {
  const [notes, setNotes] = useState('');
  const [savedNotes, setSavedNotes] = useState('');
  const [latestCreatedAt, setLatestCreatedAt] = useState<string | null>(null);
  const [pinnedCount, setPinnedCount] = useState(0);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const applyNotesPayload = useCallback((rows: ClientNote[]) => {
    const latest = latestNoteByCreatedAt(rows);
    const text = latest?.notes ?? '';
    setNotes(text);
    setSavedNotes(text);
    setLatestCreatedAt(latest?.created_at ?? null);
    setPinnedCount(rows.filter((n) => n.is_pinned).length);
  }, []);

  const loadNotes = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/clients/${clientId}/notes`);
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      const data = (await res.json()) as { notes: ClientNote[] };
      applyNotesPayload(data.notes ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [applyNotesPayload, clientId]);

  useEffect(() => {
    void loadNotes();
  }, [loadNotes]);

  const dirty = notes !== savedNotes;

  const onSave = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/clients/${clientId}/notes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notes }),
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      const data = (await res.json()) as { note: ClientNote };
      setSavedNotes(data.note.notes);
      setNotes(data.note.notes);
      setLatestCreatedAt(data.note.created_at);
      await loadNotes();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  let savedLabel: string | null = null;
  if (latestCreatedAt && !dirty) {
    try {
      savedLabel = format(parseISO(latestCreatedAt), 'MMM d, yyyy · h:mm a');
    } catch {
      savedLabel = latestCreatedAt;
    }
  }

  return (
    <>
      <div className="rounded-lg border border-stone-200 bg-white p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <p className="text-[10px] font-medium uppercase tracking-[0.22em] text-stone-500">
            Private notes
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {pinnedCount > 0 && (
              <span
                className="inline-flex items-center gap-1 rounded-full border border-amber-200/80 bg-amber-50/60 px-2 py-0.5 text-[10px] font-medium text-amber-900"
                title={`${pinnedCount} pinned note${pinnedCount === 1 ? '' : 's'}`}
              >
                <Pin className="h-3 w-3" fill="currentColor" aria-hidden />
                {pinnedCount}
              </span>
            )}
            <button
              type="button"
              onClick={() => setHistoryOpen(true)}
              className="rounded-full border border-stone-200 bg-white px-3 py-1 text-[10px] font-medium uppercase tracking-[0.16em] text-stone-700 transition-colors hover:border-stone-300 hover:bg-stone-50"
            >
              All notes
            </button>
            {savedLabel && (
              <p className="text-[10px] text-stone-400">Saved {savedLabel}</p>
            )}
          </div>
        </div>
        {loading ? (
          <CenteredSpinner label="Loading notes…" />
        ) : (
          <>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={5}
              placeholder="Formulas, sensitivities, preferences, patch-test results…"
              className="w-full resize-y rounded-md border border-stone-200 bg-[#FAF9F6] px-3 py-2 text-sm text-stone-900 placeholder:text-stone-400 focus:border-stone-400 focus:outline-none focus:ring-2 focus:ring-stone-200"
            />
            {error && (
              <p className="mt-2 text-xs text-rose-700">{error}</p>
            )}
            <div className="mt-3 flex justify-end">
              <button
                type="button"
                onClick={onSave}
                disabled={saving || !dirty}
                className="inline-flex items-center gap-1.5 rounded-full bg-stone-900 px-4 py-2 text-xs font-medium uppercase tracking-[0.18em] text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {saving ? (
                  <>
                    <Loader2 className="h-3 w-3 animate-spin" />
                    Saving…
                  </>
                ) : (
                  'Save notes'
                )}
              </button>
            </div>
          </>
        )}
      </div>

      <ClientNotesHistoryModal
        clientId={clientId}
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        onNotesUpdated={() => void loadNotes()}
      />
    </>
  );
}

function appointmentEndMs(appointment: Appointment): number {
  if (appointment.end_time) {
    const end = parseISO(appointment.end_time).getTime();
    if (Number.isFinite(end)) return end;
  }
  if (!appointment.booking_time) return NaN;
  const start = parseISO(appointment.booking_time).getTime();
  if (!Number.isFinite(start)) return NaN;
  return start + 60 * 60 * 1000;
}

function isUpcomingAppointment(appointment: Appointment, now = Date.now()) {
  const end = appointmentEndMs(appointment);
  return Number.isFinite(end) && end >= now;
}

function InlineHistoryTable({
  appointments,
  onSelect,
  suspendEscape = false,
}: {
  appointments: Appointment[];
  onSelect: (a: Appointment) => void;
  suspendEscape?: boolean;
}) {
  const [pastOpen, setPastOpen] = useState(false);
  const visible = appointments.filter(
    (a) =>
      !isAttachedExtra(a) &&
      (a.status || '').toLowerCase() !== 'pending'
  );

  if (visible.length === 0) {
    return (
      <div className="rounded-lg border border-stone-200 bg-white p-6 text-center">
        <Calendar className="mx-auto mb-2 h-5 w-5 text-stone-400" />
        <p className="text-sm text-stone-600">No appointment history yet.</p>
      </div>
    );
  }

  const upcoming: Appointment[] = [];
  const past: Appointment[] = [];
  for (const a of visible) {
    if (isUpcomingAppointment(a)) upcoming.push(a);
    else past.push(a);
  }
  upcoming.sort((a, b) => {
    const ta = a.booking_time ? parseISO(a.booking_time).getTime() : 0;
    const tb = b.booking_time ? parseISO(b.booking_time).getTime() : 0;
    return ta - tb;
  });

  return (
    <>
      <div className="overflow-hidden rounded-lg border border-stone-200 bg-[#FAF9F6]">
        <p className="border-b border-stone-200 bg-white px-4 py-2.5 text-[10px] font-medium uppercase tracking-[0.22em] text-stone-500">
          Appointment history
        </p>
        <div className="px-4 py-4">
          {upcoming.length > 0 ? (
            <AppointmentHistoryList
              appointments={upcoming}
              dayOrder="asc"
              onSelect={onSelect}
            />
          ) : (
            <p className="py-2 text-center text-sm text-stone-500">
              No upcoming bookings
            </p>
          )}
          {past.length > 0 && (
            <button
              type="button"
              onClick={() => setPastOpen(true)}
              className="mt-3 flex w-full items-center justify-center gap-1.5 py-2 text-[11px] font-medium uppercase tracking-[0.9px] text-stone-400 transition-colors hover:text-stone-600"
            >
              <ChevronDown className="h-2 w-2 stroke-[2.5]" aria-hidden />
              Show Past Appointments
            </button>
          )}
        </div>
      </div>
      <PastAppointmentsPopup
        appointments={past}
        open={pastOpen}
        onClose={() => setPastOpen(false)}
        onSelect={onSelect}
        captureEscape={!suspendEscape}
      />
    </>
  );
}

function IdentityBox({
  client,
  onEdit,
}: {
  client: Client;
  onEdit: () => void;
}) {
  const name = clientDisplayName(client.first_name, client.last_name);
  return (
    <div className="rounded-lg border border-stone-200 bg-white p-4">
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2 text-[10px] font-medium uppercase tracking-[0.22em] text-stone-500">
          <User className="h-3 w-3" />
          Client
        </div>
        <button
          type="button"
          onClick={onEdit}
          className="inline-flex items-center gap-1.5 rounded-full border border-stone-200 px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.18em] text-stone-700 transition-colors hover:bg-stone-100"
        >
          <Pencil className="h-3 w-3" />
          Edit
        </button>
      </div>

      <p className="font-serif text-xl leading-tight text-stone-900">{name}</p>

      <div className="mt-3 space-y-1.5 text-sm">
        {client.phone && (
          <a
            href={`tel:${client.phone}`}
            className="flex items-center gap-2 text-stone-700 transition-colors hover:text-stone-900"
          >
            <Phone className="h-3.5 w-3.5 text-stone-400" />
            <span className="font-mono text-[13px]">{formatPhone(client.phone)}</span>
          </a>
        )}
        {client.email && (
          <a
            href={`mailto:${client.email}`}
            className="flex items-center gap-2 text-stone-700 transition-colors hover:text-stone-900"
          >
            <Mail className="h-3.5 w-3.5 text-stone-400" />
            <span className="text-[13px]">{client.email}</span>
          </a>
        )}
        {!client.phone && !client.email && (
          <p className="text-xs italic text-stone-400">
            No contact details on file.
          </p>
        )}
      </div>
    </div>
  );
}

const actionBoxClass = (interactive: boolean, embedded = false) =>
  `group flex w-full items-center justify-between gap-3 bg-white p-4 text-left transition-colors ${
    embedded ? '' : 'rounded-lg border border-stone-200'
  } ${
    interactive
      ? embedded
        ? 'cursor-pointer hover:bg-stone-50'
        : 'cursor-pointer hover:border-stone-300 hover:bg-stone-50'
      : 'cursor-not-allowed opacity-70'
  }`;

function ConsentFormActionBox({
  client,
  onClientUpdated,
}: {
  client: Client;
  onClientUpdated: (c: Client) => void;
}) {
  const stampedPdfUrl = isStampedConsentPdfUrl(client.consent_form_url)
    ? client.consent_form_url!.trim()
    : null;
  const permanentLink =
    consentDocumentAbsoluteUrl(client.id) ?? consentDocumentPath(client.id);
  // Always cache-bust Blob URLs — overwrites keep the same pathname.
  const href = stampedPdfUrl
    ? `${stampedPdfUrl}${stampedPdfUrl.includes('?') ? '&' : '?'}v=${
        client.consent_technician_reviewed_at
          ? Date.parse(client.consent_technician_reviewed_at)
          : 'signed'
      }`
    : consentFormPath(client.id);

  const openSignedPdf = () => {
    if (!stampedPdfUrl) return;
    const url = `${stampedPdfUrl}${stampedPdfUrl.includes('?') ? '&' : '?'}v=${Date.now()}`;
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  const [confirmReview, setConfirmReview] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [sendSmsOpen, setSendSmsOpen] = useState(false);

  const sendConsentTextRow = (
    <div className="border-t border-stone-100 px-4 py-3">
      <button
        type="button"
        onClick={() => setSendSmsOpen(true)}
        className="w-full rounded-md border border-stone-200 bg-stone-50 px-3 py-2 text-left text-xs font-medium text-stone-800 transition-colors hover:border-stone-300 hover:bg-stone-100"
      >
        Send consent text
      </button>
    </div>
  );

  const sendConsentModal = sendSmsOpen ? (
    <ClientSendSmsConfirmModal
      open
      kind="consent_request"
      clientId={client.id}
      clientName={clientDisplayName(client.first_name, client.last_name)}
      clientPhone={client.phone}
      onClose={() => setSendSmsOpen(false)}
    />
  ) : null;

  const markReviewed = async () => {
    setReviewing(true);
    setReviewError(null);
    try {
      const res = await fetch(
        `/api/admin/clients/${client.id}/consent-review`,
        { method: 'POST' }
      );
      const data = (await res.json().catch(() => ({}))) as {
        client?: Client;
        error?: string;
        message?: string;
      };
      if (!res.ok || !data.client) {
        throw new Error(
          data.message || data.error || `Request failed (${res.status})`
        );
      }
      onClientUpdated(data.client);
      setConfirmReview(false);
    } catch (err) {
      setReviewError(err instanceof Error ? err.message : String(err));
    } finally {
      setReviewing(false);
    }
  };

  if (client.has_consented) {
    const reviewedAt = client.consent_technician_reviewed_at;
    return (
      <div className="overflow-hidden rounded-lg border border-stone-200 bg-white">
        <ActionBox
          embedded
          icon={<ClipboardCheck className="h-3 w-3 shrink-0 text-emerald-700/80" />}
          label="Consent Form"
          helper={
            stampedPdfUrl
              ? 'Open the official stamped PDF.'
              : 'Signed intake on file (read-only summary).'
          }
          onClick={stampedPdfUrl ? openSignedPdf : undefined}
          href={stampedPdfUrl ? undefined : href}
          ariaLabel={
            stampedPdfUrl ? 'View official signed consent PDF' : 'View signed consent form'
          }
          rightAccessory={
            <>
              <span className="text-[10px] font-medium uppercase tracking-[0.14em] text-stone-600">
                {stampedPdfUrl ? 'View signed PDF' : 'View summary'}
              </span>
              <Check className="h-4 w-4 text-emerald-600" aria-hidden />
            </>
          }
        />
        {stampedPdfUrl && (
          <div className="border-t border-stone-100 px-4 py-3">
            {reviewedAt ? (
              <div className="space-y-2">
                <p className="flex items-center gap-2 text-xs text-stone-600">
                  <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600" aria-hidden />
                  <span>
                    Reviewed by technician
                    {Number.isFinite(Date.parse(reviewedAt))
                      ? ` · ${format(new Date(reviewedAt), 'MMM d, yyyy')}`
                      : ''}
                  </span>
                </p>
                <button
                  type="button"
                  onClick={() => void markReviewed()}
                  disabled={reviewing}
                  className="inline-flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-[0.14em] text-stone-500 underline-offset-2 hover:text-stone-800 hover:underline disabled:opacity-50"
                >
                  {reviewing && (
                    <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                  )}
                  {reviewing ? 'Updating PDF…' : 'Re-apply check on PDF'}
                </button>
                {reviewError && (
                  <p className="text-xs text-rose-700" role="alert">
                    {reviewError}
                  </p>
                )}
              </div>
            ) : confirmReview ? (
              <div className="space-y-3">
                <p className="text-sm leading-relaxed text-stone-700">
                  Mark this consent PDF as reviewed by the technician? This
                  checks the box on the PDF and saves a new copy to the client
                  profile.
                </p>
                {reviewError && (
                  <p className="text-xs text-rose-700" role="alert">
                    {reviewError}
                  </p>
                )}
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmReview(false);
                      setReviewError(null);
                    }}
                    disabled={reviewing}
                    className="rounded-md border border-stone-300 bg-white px-3 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-50 disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => void markReviewed()}
                    disabled={reviewing}
                    className="inline-flex items-center gap-1.5 rounded-md border border-stone-900 bg-stone-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-stone-800 disabled:opacity-50"
                  >
                    {reviewing && (
                      <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                    )}
                    {reviewing ? 'Saving…' : 'Confirm review'}
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                <button
                  type="button"
                  onClick={() => {
                    setConfirmReview(true);
                    setReviewError(null);
                  }}
                  className="w-full rounded-md border border-stone-200 bg-stone-50 px-3 py-2 text-left text-xs font-medium text-stone-800 transition-colors hover:border-stone-300 hover:bg-stone-100"
                >
                  Mark reviewed by technician
                </button>
                {reviewError && (
                  <p className="text-xs text-rose-700" role="alert">
                    {reviewError}
                  </p>
                )}
              </div>
            )}
          </div>
        )}
        <div className="border-t border-stone-100 px-4 py-3">
          <p className="text-[10px] font-medium uppercase tracking-[0.18em] text-stone-500">
            Permanent client link
          </p>
          <p className="mt-1 text-xs text-stone-600">
            Clients can reopen their signed form anytime at this URL.
          </p>
          <div className="mt-2 flex items-center gap-2">
            <a
              href={consentDocumentPath(client.id)}
              target="_blank"
              rel="noopener noreferrer"
              className="min-w-0 flex-1 truncate font-mono text-[11px] text-stone-800 underline underline-offset-2"
            >
              {permanentLink}
            </a>
            <button
              type="button"
              onClick={() => void navigator.clipboard.writeText(permanentLink)}
              className="shrink-0 rounded-md border border-stone-200 bg-stone-50 px-2.5 py-1 text-[10px] font-medium uppercase tracking-wide text-stone-700 hover:bg-stone-100"
            >
              Copy
            </button>
          </div>
        </div>
        {sendConsentModal}
      </div>
    );
  }

  return (
    <div className="overflow-hidden rounded-lg border border-stone-200 bg-white">
      <ActionBox
        embedded
        icon={<ClipboardCheck className="h-3 w-3 shrink-0" />}
        label="Consent Form"
        helper="Send the client this link to complete intake."
        href={href}
        ariaLabel="Open consent form to fill out or share"
        rightAccessory={
          <span className="max-w-[7.5rem] text-right text-[10px] font-medium uppercase leading-tight tracking-[0.12em] text-stone-500">
            Fill out / Send form link
          </span>
        }
      />
      {sendConsentTextRow}
      {sendConsentModal}
    </div>
  );
}

function ActionBox({
  icon,
  label,
  helper,
  onClick,
  href,
  ariaLabel,
  disabled,
  rightAccessory,
  embedded,
}: {
  icon: React.ReactNode;
  label: string;
  helper: string;
  onClick?: () => void;
  href?: string;
  ariaLabel?: string;
  disabled?: boolean;
  rightAccessory?: React.ReactNode;
  embedded?: boolean;
}) {
  const interactive = !disabled && (!!onClick || !!href);
  const className = actionBoxClass(interactive, embedded);
  const inner = (
    <>
      <span className="min-w-0">
        <span className="flex items-center gap-2 text-[10px] font-medium uppercase tracking-[0.22em] text-stone-500">
          {icon}
          {label}
        </span>
        <span className="mt-1.5 block text-xs text-stone-500">{helper}</span>
      </span>
      <span className="flex shrink-0 items-center gap-2">
        {rightAccessory ?? (
          <ChevronRight className="h-4 w-4 text-stone-400 transition-transform group-hover:translate-x-0.5" />
        )}
      </span>
    </>
  );

  if (href && interactive) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={ariaLabel ?? label}
        className={className}
      >
        {inner}
      </a>
    );
  }

  return (
    <button
      type="button"
      onClick={interactive ? onClick : undefined}
      disabled={!interactive}
      aria-label={ariaLabel}
      className={className}
    >
      {inner}
    </button>
  );
}

// ─── APPOINTMENTS ───────────────────────────────────────────────────────────

function AppointmentsView({
  client,
  onClientUpdated,
}: {
  client: Client;
  onClientUpdated?: (client: Client) => void;
}) {
  const [appts, setAppts] = useState<Appointment[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // The appointment currently open in the stacked AppointmentModal,
  // or null when no modal is up. Clicking any history row sets this;
  // the modal closing clears it.
  const [openAppointment, setOpenAppointment] = useState<Appointment | null>(
    null
  );
  // Bumped whenever an actual mutation happens inside the stacked
  // modal (cancel / no-show / reschedule), which re-runs the fetch
  // effect below. Just opening and closing an appointment without
  // changes leaves this untouched — so the list stays exactly as it
  // was and no network roundtrip happens at all.
  const [refreshKey, setRefreshKey] = useState(0);

  // Set by the stacked AppointmentModal's onMutated callback when
  // the admin actually changes the booking (cancel / no-show /
  // reschedule). Read by `handleCloseStacked` below to decide
  // whether to bump `refreshKey`. Declared with the other hooks so
  // it stays above the early returns further down — moving it past
  // them is a Rules-of-Hooks violation and caused an infinite
  // remount + refetch loop in an earlier iteration.
  const mutatedRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetch(`/api/admin/clients/${client.id}/appointments`)
      .then(async (res) => {
        if (!res.ok) {
          const text = await res.text();
          throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
        }
        return res.json() as Promise<{ appointments: Appointment[] }>;
      })
      .then((data) => {
        if (!cancelled) setAppts(data.appointments);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client.id, refreshKey]);

  if (loading) return <CenteredSpinner label="Loading history…" />;
  if (error) return <InlineError message={error} />;
  if (!appts || appts.length === 0) {
    return (
      <div className="rounded-lg border border-stone-200 bg-white p-8 text-center">
        <Calendar className="mx-auto mb-3 h-6 w-6 text-stone-400" />
        <p className="text-sm text-stone-600">
          No appointments on file for this client yet.
        </p>
      </div>
    );
  }

  // Split into upcoming vs past for a more scannable view. Future
  // bookings are the most useful at a glance, so they sit on top
  // and we leave a subtle divider before the historical rows.
  //
  // Pending rows (slot picked, checkout not finished) never belong in
  // a client's history — only confirmed bookings and cancellations.
  const visibleAppts = appts.filter(
    (a) =>
      !isAttachedExtra(a) &&
      (a.status || '').toLowerCase() !== 'pending'
  );
  if (visibleAppts.length === 0) {
    return (
      <div className="rounded-lg border border-stone-200 bg-white p-8 text-center">
        <Calendar className="mx-auto mb-3 h-6 w-6 text-stone-400" />
        <p className="text-sm text-stone-600">
          No appointments on file for this client yet.
        </p>
      </div>
    );
  }

  const now = Date.now();
  const upcoming: Appointment[] = [];
  const past: Appointment[] = [];
  for (const a of visibleAppts) {
    const t = a.booking_time ? parseISO(a.booking_time).getTime() : NaN;
    if (Number.isFinite(t) && t >= now) {
      upcoming.push(a);
    } else {
      past.push(a);
    }
  }
  // Upcoming list naturally sorts ASC (soonest first), past stays
  // DESC (most recent first).
  upcoming.sort((a, b) => {
    const ta = a.booking_time ? parseISO(a.booking_time).getTime() : 0;
    const tb = b.booking_time ? parseISO(b.booking_time).getTime() : 0;
    return ta - tb;
  });

  const handleSelect = (a: Appointment) => setOpenAppointment(a);

  const handleCloseStacked = () => {
    setOpenAppointment(null);
    // Only refetch when the booking actually changed. A pure
    // open-and-close (admin just peeked at details) skips the
    // network roundtrip entirely and snaps straight back to the
    // already-rendered list — no spinner, no flicker.
    if (mutatedRef.current) {
      setRefreshKey((k) => k + 1);
      mutatedRef.current = false;
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {upcoming.length > 0 && (
        <Section label="Upcoming">
          <AppointmentHistoryList
            appointments={upcoming}
            dayOrder="asc"
            onSelect={handleSelect}
          />
        </Section>
      )}
      {past.length > 0 && (
        <Section label="Past">
          <AppointmentHistoryList
            appointments={past}
            dayOrder="desc"
            onSelect={handleSelect}
          />
        </Section>
      )}

      {openAppointment && (
        <AppointmentModal
          appointment={openAppointment}
          siblingCandidates={appts ?? []}
          onClose={handleCloseStacked}
          onMutated={() => {
            mutatedRef.current = true;
          }}
          onClientUpdated={(update) => {
            if (!onClientUpdated) return;
            noteClientFlagUpdate(client, update, onClientUpdated, () => {
              setAppts((prev) =>
                prev ? prev.map((a) => appointmentWithFlag(a, false)) : prev
              );
              setOpenAppointment((prev) =>
                prev ? appointmentWithFlag(prev, false) : prev
              );
            });
          }}
          onPaymentUpdated={(
            payment: TerminalPaymentSummary | null,
            appointmentIds?: string[],
            payments?: TerminalPaymentSummary[] | null
          ) => {
            mutatedRef.current = true;
            const ids = appointmentIds?.length
              ? appointmentIds
              : [openAppointment.id];
            setOpenAppointment((prev) =>
              prev &&
              (ids.includes(prev.id) ||
                prev.extras?.some((e) => ids.includes(e.id)))
                ? withPatchedPayments(prev, ids, payment, payments)
                : prev
            );
            setAppts((prev) =>
              prev
                ? prev.map((a) =>
                    ids.includes(a.id) ||
                    a.extras?.some((e) => ids.includes(e.id))
                      ? withPatchedPayments(a, ids, payment, payments)
                      : a
                  )
                : prev
            );
          }}
          onExtrasUpdated={(extras, visit) => {
            mutatedRef.current = true;
            const patch = (prev: Appointment) =>
              visit
                ? {
                    ...prev,
                    ...visit,
                    extras: visit.extras ?? extras,
                    extra_count: visit.extra_count ?? extras.length,
                  }
                : { ...prev, extras, extra_count: extras.length };
            setOpenAppointment((prev) => (prev ? patch(prev) : prev));
            setAppts((prev) =>
              prev
                ? prev.map((a) =>
                    a.id === openAppointment.id ? patch(a) : a
                  )
                : prev
            );
          }}
          stacked
          allowClientProfileLink={false}
        />
      )}
    </div>
  );
}

function Section({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <p className="mb-2 text-[10px] font-medium uppercase tracking-[0.22em] text-stone-500">
        {label}
      </p>
      {children}
    </div>
  );
}

// ─── PICTURES (with lightbox) ──────────────────────────────────────────────

// iPhones emit HEIC/HEIF by default — Chrome/Firefox on desktop can't
// decode them, which broke both browser-image-compression and Vercel
// Blob's content sniffer. Detect by MIME first (most reliable) and
// fall back to filename extension for browsers/OSes that leave the
// File.type empty for HEIC.
function isHeicFile(file: File): boolean {
  const mime = file.type.toLowerCase();
  if (mime === 'image/heic' || mime === 'image/heif') return true;
  return /\.(heic|heif)$/i.test(file.name);
}

// Convert a HEIC/HEIF File to a real JPEG File. We try every
// available path in order of preference:
//
//   1. Native browser decoder. Chrome 121+ on macOS, Safari, and
//      Edge (Windows w/ HEIF codec) can decode HEIC straight into
//      an <img>. We blit that to a canvas and re-encode as JPEG.
//      Zero library cost and handles modern HEIC variants
//      (10-bit, HDR, P3) that older WASM decoders choke on.
//
//   2. heic2any (libheif-js WASM). Fallback for browsers without
//      native HEIC support — Firefox, Chrome on bare Windows.
//      Note: ships an old libheif build that rejects newer Apple
//      HEIC profiles with `ERR_LIBHEIF format not supported`, so
//      this path will fail on iPhone 12 Pro+ HDR shots.
async function convertHeicToJpeg(file: File): Promise<File> {
  const targetName = file.name.replace(/\.(heic|heif)$/i, '.jpg');

  // ── 1. Native browser decoder ─────────────────────────────────
  try {
    return await decodeImageToJpegFile(file, targetName);
  } catch (nativeErr) {
    console.warn(
      '[ClientProfileModal] native HEIC decode failed, falling back to heic2any',
      nativeErr
    );
  }

  // ── 2. heic2any (libheif-js WASM) ─────────────────────────────
  const { default: heic2any } = await import('heic2any');
  const converted = await heic2any({
    blob: file,
    toType: 'image/jpeg',
    quality: 0.92,
  });
  const jpegBlob = Array.isArray(converted) ? converted[0] : converted;
  return new File([jpegBlob], targetName, {
    type: 'image/jpeg',
    lastModified: file.lastModified,
  });
}

// Decode any browser-supported image format (incl. HEIC when the
// OS decoder is available) to a JPEG File via canvas.
async function decodeImageToJpegFile(
  file: File,
  targetName: string
): Promise<File> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () =>
        reject(new Error('Browser cannot decode this image format'));
      el.src = url;
    });

    if (img.naturalWidth === 0 || img.naturalHeight === 0) {
      throw new Error('Image decoded to zero dimensions');
    }

    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not obtain 2D canvas context');
    ctx.drawImage(img, 0, 0);

    const blob: Blob | null = await new Promise((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', 0.92)
    );
    if (!blob) throw new Error('Canvas → JPEG export returned empty blob');

    return new File([blob], targetName, {
      type: 'image/jpeg',
      lastModified: file.lastModified,
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

// heic2any (and other worker-backed libs) routinely reject with a
// raw DOM Event instead of an Error, which makes `.message` return
// undefined and our user-facing toast collapse to "unknown error".
// This pulls something useful out regardless of the rejection shape.
function describeUnknownError(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  if (typeof Event !== 'undefined' && err instanceof Event) {
    const target = err.target as
      | { error?: { message?: string }; src?: string }
      | null;
    if (target?.error?.message) return target.error.message;
    return `${err.type || 'event'} from ${target?.src ?? 'worker'}`;
  }
  if (err && typeof err === 'object') {
    const maybeMessage = (err as { message?: unknown }).message;
    if (typeof maybeMessage === 'string' && maybeMessage) return maybeMessage;
    try {
      const json = JSON.stringify(err);
      if (json && json !== '{}') return json;
    } catch {
      // fall through
    }
    return Object.prototype.toString.call(err);
  }
  return String(err);
}

function PicturesView({ client }: { client: Client }) {
  const [photos, setPhotos] = useState<ClientPhoto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // Two-stage upload state so the UI can distinguish the
  // (CPU-bound, occasionally slow) client-side compression
  // pass from the actual network upload. Both phases disable
  // the button; only the label changes.
  const [uploadPhase, setUploadPhase] = useState<
    'idle' | 'converting' | 'compressing' | 'uploading'
  >('idle');
  const uploading = uploadPhase !== 'idle';
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<ClientPhoto | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetch(`/api/admin/clients/${client.id}/photos`)
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(
            await readAdminFetchError(
              res,
              "Couldn't load photos. Please try again."
            )
          );
        }
        return res.json() as Promise<{ photos: ClientPhoto[] }>;
      })
      .then((data) => {
        if (!cancelled) setPhotos(data.photos);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client.id]);

  const onUploadClick = () => {
    if (uploading) return;
    fileInputRef.current?.click();
  };

  const onFileChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const input = e.currentTarget;
      const file = input.files?.[0];
      // Reset the input so the same file can be picked again next
      // time (browsers don't fire `change` for identical re-select).
      input.value = '';
      if (!file) return;

      // Flip the spinner on IMMEDIATELY so the user sees feedback
      // even before the HEIC→JPEG conversion / compression starts —
      // both can take 1-2 s on older devices.
      const isHeic = isHeicFile(file);
      setUploadPhase(isHeic ? 'converting' : 'compressing');
      setUploadError(null);

      try {
        // iPhone HEIC/HEIF → JPEG. The conversion helper tries
        // the native browser decoder first (Chrome 121+ on macOS,
        // Safari, Edge w/ HEIF codec) and falls back to heic2any.
        // BOTH can fail on newer iPhone HEIC variants (HDR /
        // 10-bit / Live Photo sequences) which Apple ships by
        // default on iPhone 12 Pro+. When that happens we don't
        // block — the server route runs sharp (libvips + libheif,
        // current build) which handles every Apple HEIC profile.
        let workingFile: File = file;
        if (isHeic) {
          try {
            workingFile = await convertHeicToJpeg(file);
          } catch (convertErr) {
            console.warn(
              '[ClientProfileModal] client-side HEIC decode failed — deferring conversion to the server',
              {
                raw: convertErr,
                file: {
                  name: file.name,
                  type: file.type || '(empty)',
                  size: file.size,
                },
              }
            );
            // workingFile stays as the raw HEIC. Skip the
            // browser-image-compression pass below — it'd fail
            // for the same reason heic2any did.
          }
          setUploadPhase('compressing');
        }

        // Client-side compression keeps us comfortably under
        // Vercel's 4.5 MB serverless request-body cap. Modern
        // phone cameras routinely emit 5-10 MB JPEGs which were
        // tripping HTTP 413 (file_too_large) at the edge before
        // they ever reached our route handler. We only run this
        // on files we KNOW the browser can decode — raw HEIC
        // would just fail in the canvas read and waste 1-2 s.
        let uploadFile: File = workingFile;
        const stillHeic = isHeicFile(workingFile);
        if (workingFile.type.startsWith('image/') && !stillHeic) {
          try {
            const compressed = await imageCompression(workingFile, {
              maxSizeMB: 1,
              maxWidthOrHeight: 1920,
              useWebWorker: true,
            });
            // The lib returns a File whose `name` may have been
            // rewritten (e.g. ".heic" → ".jpeg" via re-encoding).
            // Re-wrap to lock in the working filename so the
            // server's existing `${Date.now()}-${rand}-${name}`
            // unique-suffix logic stays deterministic.
            uploadFile = new File([compressed], workingFile.name, {
              type: compressed.type || workingFile.type,
              lastModified: workingFile.lastModified,
            });
          } catch (compressErr) {
            // Don't block the upload if compression itself fails
            // (OOM on very large images, unsupported codec, etc.).
            // Fall back to the working (post-conversion) file and
            // let the server reject it if it's too big.
            console.warn(
              '[ClientProfileModal] image compression failed; uploading original',
              compressErr
            );
          }
        }

        setUploadPhase('uploading');
        const form = new FormData();
        // Third arg to FormData.append pins the filename the server
        // sees, independent of `uploadFile.name`. Use the post-HEIC
        // name so the stored blob has a `.jpg` extension that
        // matches its actual bytes.
        form.append('file', uploadFile, workingFile.name);
        const res = await fetch(`/api/admin/clients/${client.id}/photos`, {
          method: 'POST',
          body: form,
        });
        if (!res.ok) {
          throw new Error(
            await readAdminFetchError(
              res,
              "Couldn't upload that photo. Please try again."
            )
          );
        }
        const data = (await res.json()) as { photo: ClientPhoto };
        setPhotos((prev) => (prev ? [data.photo, ...prev] : [data.photo]));
      } catch (err) {
        setUploadError(err instanceof Error ? err.message : String(err));
      } finally {
        setUploadPhase('idle');
      }
    },
    [client.id]
  );

  // Deletion is initiated from inside the Lightbox button. The
  // confirm dialog lives in the Lightbox too (so a cancelled
  // confirm doesn't reach us at all). On success we drop the row
  // from local state AND unmount the lightbox by clearing the
  // selection — that's why this lives in PicturesView, not in
  // the Lightbox itself.
  const handleDeletePhoto = useCallback(
    async (photoId: number, blobUrl: string) => {
      const res = await fetch(`/api/admin/clients/${client.id}/photos`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ photoId, blobUrl }),
      });
      if (!res.ok) {
        throw new Error(
          await readAdminFetchError(
            res,
            "Couldn't delete that photo. Please try again."
          )
        );
      }
      setPhotos((prev) =>
        prev ? prev.filter((p) => p.id !== photoId) : prev
      );
      setLightbox(null);
    },
    [client.id]
  );

  if (loading) return <CenteredSpinner label="Loading photos…" />;
  if (error) return <InlineError message={error} />;

  return (
    <div className="flex flex-col gap-3">
      {uploadError && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
          Upload failed — {userFacingAdminError(uploadError)}
        </div>
      )}

      <div className="grid grid-cols-3 gap-2">
        <button
          type="button"
          onClick={onUploadClick}
          disabled={uploading}
          aria-label="Upload photo"
          className={`flex aspect-square flex-col items-center justify-center gap-1 rounded-md border-2 border-dashed border-stone-300 bg-stone-50 text-stone-500 transition-colors ${
            uploading
              ? 'cursor-not-allowed opacity-70'
              : 'cursor-pointer hover:border-stone-400 hover:bg-stone-100 hover:text-stone-700'
          }`}
        >
          {uploading ? (
            <>
              <Loader2 className="h-6 w-6 animate-spin" />
              <span className="text-[10px] font-medium uppercase tracking-[0.18em]">
                {uploadPhase === 'converting'
                  ? 'Converting'
                  : uploadPhase === 'compressing'
                    ? 'Processing'
                    : 'Uploading'}
              </span>
            </>
          ) : (
            <>
              <Plus className="h-6 w-6" strokeWidth={1.6} />
              <span className="text-[10px] font-medium uppercase tracking-[0.18em]">
                Upload
              </span>
            </>
          )}
        </button>

        {photos?.map((photo) => (
          <button
            key={photo.id}
            type="button"
            onClick={() => setLightbox(photo)}
            className="group relative aspect-square overflow-hidden rounded-md border border-stone-200 bg-stone-100 transition-shadow hover:shadow-md focus:outline-none focus-visible:ring-2 focus-visible:ring-stone-900"
            aria-label={`Open photo from ${format(parseISO(photo.uploaded_at), 'MMM d, yyyy')}`}
          >
            {/*
              Native <img> rather than next/image — these blobs are
              public Vercel-hosted images that the user just uploaded.
              next/image would require us to allow the blob hostname
              in next.config and would re-process every photo the
              admin uploads, which isn't needed here.
            */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={photo.blob_url}
              alt=""
              loading="lazy"
              className="h-full w-full object-cover transition-transform group-hover:scale-105"
            />
          </button>
        ))}
      </div>

      {photos && photos.length === 0 && !uploading && (
        <p className="px-1 text-xs italic text-stone-400">
          No photos yet — use the upload tile to add reference shots.
        </p>
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/avif,image/gif,image/heic,image/heif"
        className="hidden"
        onChange={onFileChange}
      />

      {lightbox && (
        <Lightbox
          photo={lightbox}
          onClose={() => setLightbox(null)}
          onDelete={handleDeletePhoto}
        />
      )}
    </div>
  );
}

function Lightbox({
  photo,
  onClose,
  onDelete,
}: {
  photo: ClientPhoto;
  onClose: () => void;
  /**
   * Server round-trip + local state cleanup, owned by PicturesView.
   * Resolves on success (and PicturesView unmounts us by clearing
   * the lightbox selection), rejects on HTTP failure so we can
   * show an inline error pill below the delete button.
   */
  onDelete: (photoId: number, blobUrl: string) => Promise<void>;
}) {
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [showConfirm, setShowConfirm] = useState(false);

  // ESC handling, in priority order:
  //   1. If a request is mid-flight: do nothing.
  //   2. If the confirm dialog is open: dismiss the confirm
  //      (keeps the user in the lightbox).
  //   3. Otherwise: close the lightbox.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      if (isDeleting) return;
      if (showConfirm) {
        setShowConfirm(false);
        return;
      }
      onClose();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, isDeleting, showConfirm]);

  // Backdrop click closes the lightbox — but NOT while the confirm
  // dialog is open (that would yank the lightbox out from under
  // the dialog) and NOT during an in-flight delete.
  const onBackdropClick = () => {
    if (isDeleting || showConfirm) return;
    onClose();
  };

  const onDeleteClick = (e: React.MouseEvent) => {
    // Don't bubble to backdrop.
    e.stopPropagation();
    if (isDeleting) return;
    setDeleteError(null);
    setShowConfirm(true);
  };

  const cancelConfirm = (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (isDeleting) return;
    setShowConfirm(false);
  };

  const confirmDelete = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isDeleting) return;
    setIsDeleting(true);
    setShowConfirm(false);
    try {
      await onDelete(photo.id, photo.blob_url);
      // Parent clears the lightbox selection on success, which
      // unmounts us — no further state work needed here.
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : String(err));
      setIsDeleting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-100 flex items-center justify-center bg-black/90 p-4"
      onClick={onBackdropClick}
      role="presentation"
    >
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          if (isDeleting || showConfirm) return;
          onClose();
        }}
        disabled={isDeleting || showConfirm}
        aria-label="Close photo"
        className="absolute right-4 top-4 inline-flex h-10 w-10 items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <X className="h-5 w-5" />
      </button>

      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={photo.blob_url}
        alt=""
        className="max-h-full max-w-full rounded-md object-contain"
        onClick={(e) => e.stopPropagation()}
      />

      {/* Destructive trigger. Bottom-centred so the X stays clean
          and the user has to deliberately reach for it. Rose tint
          + subtle backdrop blur matches our admin aesthetic. */}
      <button
        type="button"
        onClick={onDeleteClick}
        disabled={isDeleting || showConfirm}
        aria-label="Delete photo"
        className="absolute bottom-6 left-1/2 inline-flex -translate-x-1/2 items-center gap-2 rounded-full border border-rose-300/40 bg-rose-500/15 px-5 py-2.5 text-sm font-medium text-rose-100 backdrop-blur-sm transition-colors hover:border-rose-300/60 hover:bg-rose-500/25 disabled:cursor-not-allowed disabled:opacity-60"
      >
        {isDeleting ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>Deleting…</span>
          </>
        ) : (
          <>
            <Trash2 className="h-4 w-4" strokeWidth={1.8} />
            <span>Delete photo</span>
          </>
        )}
      </button>

      {deleteError && (
        <div
          className="absolute bottom-20 left-1/2 -translate-x-1/2 rounded-md border border-rose-300/40 bg-rose-950/50 px-3 py-1.5 text-xs text-rose-100 backdrop-blur-sm"
          onClick={(e) => e.stopPropagation()}
          role="alert"
        >
          Couldn’t delete — {deleteError}
        </div>
      )}

      {/* Custom confirm dialog. Replaces the native window.confirm
          so the destructive prompt matches the rest of the admin
          UI (cream card, serif heading, rose CTA). Sits on top of
          the lightbox via z-110 (lightbox itself is z-100). */}
      {showConfirm && (
        <ConfirmDeleteDialog
          onCancel={cancelConfirm}
          onConfirm={confirmDelete}
        />
      )}
    </div>
  );
}

function ConfirmDeleteDialog({
  onCancel,
  onConfirm,
}: {
  onCancel: (e?: React.MouseEvent) => void;
  onConfirm: (e: React.MouseEvent) => void;
}) {
  return (
    <div
      className="absolute inset-0 z-110 flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
      onClick={onCancel}
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-delete-photo-title"
    >
      <div
        className="w-full max-w-sm overflow-hidden rounded-2xl border border-stone-200/80 bg-stone-50 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start gap-3 px-6 pt-6">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-rose-100 text-rose-600">
            <Trash2 className="h-5 w-5" strokeWidth={1.6} />
          </span>
          <div className="flex-1">
            <h3
              id="confirm-delete-photo-title"
              className="font-serif text-lg leading-tight text-stone-900"
            >
              Delete this photo?
            </h3>
            <p className="mt-1.5 text-sm leading-relaxed text-stone-600">
              The photo will be permanently removed from the client’s gallery.
              This action cannot be undone.
            </p>
          </div>
        </div>

        {/* Footer / actions. Subtle divider matches the rest of
            our card UI; Cancel on the left as a safe escape hatch,
            destructive primary on the right. */}
        <div className="mt-6 flex items-center justify-end gap-2 border-t border-stone-200/70 bg-stone-100/50 px-5 py-3">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-md border border-stone-300 bg-white px-4 py-2 text-sm font-medium text-stone-700 transition-colors hover:border-stone-400 hover:bg-stone-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            autoFocus
            className="inline-flex items-center gap-1.5 rounded-md bg-rose-600 px-4 py-2 text-sm font-medium text-white shadow-sm transition-colors hover:bg-rose-700 focus:outline-none focus:ring-2 focus:ring-rose-500/40 focus:ring-offset-2 focus:ring-offset-stone-50"
          >
            <Trash2 className="h-4 w-4" strokeWidth={1.8} />
            Delete photo
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── EDIT INFO ──────────────────────────────────────────────────────────────

function EditInfoView({
  client,
  onCancel,
  onSaved,
}: {
  client: Client;
  onCancel: () => void;
  onSaved: (updated: Client) => void;
}) {
  const [firstName, setFirstName] = useState(client.first_name ?? '');
  const [lastName, setLastName] = useState(client.last_name ?? '');
  const [email, setEmail] = useState(client.email ?? '');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);

    // Send fields that changed. Empty strings → null (explicit clear).
    const payload: Record<string, string | null> = {};
    const next = {
      first_name: firstName.trim(),
      last_name: lastName.trim(),
      email: email.trim().toLowerCase(),
    };
    const prev = {
      first_name: (client.first_name ?? '').trim(),
      last_name: (client.last_name ?? '').trim(),
      email: (client.email ?? '').trim().toLowerCase(),
    };
    if (next.first_name !== prev.first_name) {
      payload.first_name = next.first_name.length ? next.first_name : null;
    }
    if (next.last_name !== prev.last_name) {
      payload.last_name = next.last_name.length ? next.last_name : null;
    }
    if (next.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next.email)) {
      setError('Enter a valid email address.');
      setSubmitting(false);
      return;
    }
    if (next.email !== prev.email) {
      payload.email = next.email.length ? next.email : null;
    }
    if (Object.keys(payload).length === 0) {
      onCancel();
      return;
    }

    try {
      const res = await fetch(`/api/admin/clients/${client.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        const msg =
          (data && typeof data === 'object' && 'message' in data
            ? (data as { message?: string }).message
            : null) || `HTTP ${res.status}`;
        throw new Error(msg);
      }
      const data = (await res.json()) as { client: Client };
      onSaved(data.client);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4">
      <div className="rounded-lg border border-stone-200 bg-white p-4">
        <p className="mb-3 flex items-center gap-2 text-[10px] font-medium uppercase tracking-[0.22em] text-stone-500">
          <Pencil className="h-3 w-3" />
          Edit profile
        </p>

        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-2 gap-3">
            <LabeledInput
              id="first_name"
              label="First name"
              value={firstName}
              onChange={setFirstName}
              autoComplete="given-name"
            />
            <LabeledInput
              id="last_name"
              label="Last name"
              value={lastName}
              onChange={setLastName}
              autoComplete="family-name"
            />
          </div>
          <LabeledInput
            id="email"
            label="Email (optional)"
            value={email}
            onChange={setEmail}
            type="email"
            autoComplete="email"
            placeholder="Leave blank if unknown"
          />
          <p className="text-[11px] text-stone-500">
            Phone ({client.phone ? formatPhone(client.phone) : '—'}) is the
            client&rsquo;s unique identifier and can&rsquo;t be changed here.
          </p>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
          {error}
        </div>
      )}

      <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-full border border-stone-200 bg-white px-4 py-2 text-xs font-medium uppercase tracking-[0.18em] text-stone-700 transition-colors hover:bg-stone-100"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={submitting}
          className="inline-flex items-center gap-1.5 rounded-full bg-stone-900 px-4 py-2 text-xs font-medium uppercase tracking-[0.18em] text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {submitting ? (
            <>
              <Loader2 className="h-3 w-3 animate-spin" />
              Saving…
            </>
          ) : (
            <>
              <Upload className="h-3 w-3" />
              Save changes
            </>
          )}
        </button>
      </div>
    </form>
  );
}

function LabeledInput({
  id,
  label,
  value,
  onChange,
  type,
  placeholder,
  autoComplete,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
  placeholder?: string;
  autoComplete?: string;
}) {
  return (
    <label htmlFor={id} className="flex flex-col gap-1.5">
      <span className="text-[10px] font-medium uppercase tracking-[0.18em] text-stone-500">
        {label}
      </span>
      <input
        id={id}
        type={type ?? 'text'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        autoComplete={autoComplete}
        className="rounded-md border border-stone-200 bg-white px-3 py-2 text-sm text-stone-900 placeholder:text-stone-400 focus:border-stone-400 focus:outline-none focus:ring-2 focus:ring-stone-200"
      />
    </label>
  );
}

// ─── SHARED HELPERS ─────────────────────────────────────────────────────────

function CenteredSpinner({ label }: { label: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 py-12 text-stone-500">
      <Loader2 className="h-6 w-6 animate-spin" />
      <p className="text-xs uppercase tracking-[0.18em]">{label}</p>
    </div>
  );
}

function InlineError({
  message,
  onRetry,
}: {
  message: string;
  onRetry?: () => void;
}) {
  return (
    <div className="rounded-lg border border-rose-200 bg-rose-50 p-4 text-sm text-rose-900">
      <p className="font-medium">Something went wrong</p>
      <p className="mt-1 text-xs leading-relaxed break-words">
        {userFacingAdminError(message)}
      </p>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="mt-3 inline-flex items-center gap-1.5 rounded-full border border-rose-300 bg-white px-3 py-1.5 text-[11px] font-medium uppercase tracking-[0.16em] text-rose-700 transition-colors hover:bg-rose-100"
        >
          <Scissors className="h-3 w-3" />
          Retry
        </button>
      )}
    </div>
  );
}

// Pretty-print a normalised (digits-only) US phone as (123) 456-7890.
// 10-digit and 11-digit (leading 1) forms render in the canonical US
// shape; anything else falls back to the raw digits so we don't
// mangle international numbers we don't recognise.
const formatPhoneCache = new Map<string, string>();
function formatPhone(digits: string): string {
  const cached = formatPhoneCache.get(digits);
  if (cached) return cached;
  let out = digits;
  if (digits.length === 10) {
    out = `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  } else if (digits.length === 11 && digits.startsWith('1')) {
    out = `+1 (${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
  }
  formatPhoneCache.set(digits, out);
  return out;
}

