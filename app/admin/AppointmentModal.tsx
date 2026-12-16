'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { parseISO } from 'date-fns';
import {
  formatStudioClockRange,
  formatStudioDateLong,
  formatStudioDateShort,
  isSameStudioDay,
} from '@/lib/studio-calendar';
import {
  AlertCircle,
  ArrowLeft,
  Calendar,
  CheckCircle2,
  ChevronRight,
  Clock,
  CreditCard,
  DollarSign,
  Flag,
  Heart,
  Loader2,
  Mail,
  MessageSquare,
  Phone,
  Plus,
  Minus,
  RefreshCw,
  Scissors,
  Trash2,
  Wifi,
  X,
} from 'lucide-react';

import { clientBookingNotesForDisplay } from '@/lib/cal-booking-notes';
import {
  applyTerminalDiscount,
  formatCentsAsDollarInput,
  isValidTerminalCustomAmountCents,
  parseDollarsToCents,
  TERMINAL_DISCOUNT_PERCENTS,
  type TerminalDiscountPercent,
} from '@/lib/terminal-discount';

import type {
  Appointment,
  AppointmentPaymentKind,
  AppointmentStatus,
  Client,
  TerminalPaymentSummary,
} from './types';
import {
  appointmentHasEnded,
  appointmentServiceLabel,
  clientDisplayName,
  canChangeAppointmentService,
  isAppointmentReadOnly,
} from './helpers';
import { getServiceColor } from './serviceColors';
import {
  NO_SHOW_PENALTY_FRACTION,
  penaltyAmountCents,
} from '@/lib/no-show-penalty';
import { appointmentHasVaultedCard } from '@/lib/client-crm-stats';
import ClientProfileModal from './ClientProfileModal';
import {
  appointmentQuotedCents,
  unpaidExtras,
  withPatchedPayments,
} from '@/lib/appointment-extras';
import {
  CHAIR_DURATION_MAX_MIN,
  CHAIR_DURATION_MIN_MIN,
  CHAIR_DURATION_STEP_MIN,
  displayedChairDurationMins,
  formatChairDurationLabel,
} from '@/lib/chair-duration';
import { isAppointmentSettled } from './settlementDisplay';
import ManualBookingServicePicker from './components/ManualBookingServicePicker';
import AdminRescheduleView from './components/AdminRescheduleView';
import ChangeServiceView from './components/ChangeServiceView';
import AdminSendSmsCheckbox from './components/AdminSendSmsCheckbox';
import type {
  ManualBookingServiceGroupHeader,
  ManualBookingServiceOption,
} from './components/manual-booking-utils';

interface Props {
  appointment: Appointment;
  /** Other bookings already on screen — used to list same-day unpaid siblings. */
  siblingCandidates?: Appointment[];
  onClose: () => void;
  /**
   * Set when this modal is rendered ON TOP of another modal — e.g.
   * opened from the appointment-history list inside a
   * ClientProfileModal. Two things change in that mode:
   *
   *   1. z-index bumps from z-60 to z-70 so the new shell stacks
   *      visually above the underlying one (which sits at z-60).
   *   2. ESC dispatches through a module-scope LIFO stack (see
   *      `escStack` below) so a single keystroke only dismisses
   *      the topmost modal, not every open modal in the tree.
   *
   * Body scroll lock is safe to leave unchanged: the snapshot
   * pattern stores the parent's already-locked value on mount and
   * restores it on unmount, so the outer modal's lock survives.
   */
  stacked?: boolean;
  /**
   * Fires immediately before `onClose` whenever the user actually
   * mutated the appointment from inside the modal (status PATCH:
   * no-show / cancel, OR a successful reschedule). NOT called when
   * the user just opens and closes without changes — that means
   * a parent rendering a list can skip the refetch in the
   * just-looking case.
   *
   * router.refresh() is still fired by the modal itself for every
   * mutation, so server components stay consistent regardless of
   * whether the parent uses this callback.
   */
  onMutated?: () => void;
  /**
   * When false, the client name in the appointment modal is display-only.
   * Use when the modal is opened from ClientProfileModal — the admin is
   * already on that client's profile.
   */
  allowClientProfileLink?: boolean;
  /**
   * Fired when the nested ClientProfileModal patches the CRM client
   * (e.g. clearing the no-show attention flag) so calendar parents can
   * update pill markers immediately.
   */
  onClientUpdated?: (
    client: Pick<Client, 'phone' | 'email' | 'no_show_flag'>
  ) => void;
  /**
   * Fired when cash/comp/card settlement (or undo) succeeds so parents
   * can patch `selectedAppointment` + list/calendar rows without waiting
   * for a close/reopen cycle. `null` means the appointment is unpaid again.
   */
  onPaymentUpdated?: (
    payment: TerminalPaymentSummary | null,
    appointmentIds?: string[],
    payments?: TerminalPaymentSummary[] | null
  ) => void;
  onExtrasUpdated?: (
    extras: Appointment[],
    visit?: Appointment | null
  ) => void;
  catalogueServices?: ManualBookingServiceOption[];
  catalogueGroupHeaders?: ManualBookingServiceGroupHeader[];
}

/**
 * Module-scope LIFO stack of open AppointmentModal close handlers.
 * Whenever an instance mounts it pushes its `onClose`; on unmount
 * it removes itself. The keydown handler each instance registers
 * only fires for the topmost entry, so a stack of N modals
 * (e.g. dashboard → appointment → client → another appointment)
 * dismisses one ESC press at a time.
 *
 * We keep this here (rather than a Context provider) because it's
 * a cross-tree concern — a modal opened from inside another
 * modal's body has no shared React parent that could mediate.
 */
const escStack: Array<() => void> = [];

/**
 * The modal's top-level content swap. AppointmentModal owns the
 * outer shell (backdrop, card, ESC handler, scroll lock) and routes
 * between the appointment-detail body and the ClientProfileModal
 * body based on this state. We keep the routing here rather than at
 * the dashboard level because closing the modal should land back on
 * the calendar regardless of which content view was active when the
 * close happened — a single top-level `onClose` is the right shape.
 */
type ModalView = 'appointment' | 'client';

/** In-modal confirmation before cancel / no-show status PATCH. */
type StatusConfirmKind = 'no-show' | 'cancel';

/**
 * AppointmentModal
 *
 * Detail overlay for a single booking. Opens above the dashboard (and
 * above SingleDayModal when stacked) at z-[60] so it always wins
 * stacking-context fights with anything else on screen.
 *
 * Layout:
 *   - Fixed-position backdrop, clickable-to-close (matches the rest of
 *     the admin modal vocabulary).
 *   - Card container: rounded, cream surface, generous padding,
 *     scrollable interior if the boxes ever exceed viewport height
 *     (long descriptions on small phones).
 *   - Three stacked information boxes (Client / Date & Time / Service)
 *     separated by `gap-4`. Each box renders as its own card so the
 *     modal reads as a "details sheet" rather than a single block.
 *   - Action footer with three placeholder buttons (Reschedule /
 *     No-show / Cancel) — wired to a placeholder alert per spec until
 *     the corresponding endpoints land.
 *
 * Accessibility:
 *   - `role="dialog"` + `aria-modal="true"` on the card,
 *   - `aria-label` describing the booking,
 *   - ESC closes (parented at window so it works regardless of focus),
 *   - Body scroll is locked while open so the page underneath can't
 *     scroll past the backdrop.
 *
 * Note on stacked modals: when AppointmentModal opens from within
 * SingleDayModal, both want to lock body overflow. We restore the
 * previously-observed value on unmount, so the outer modal's lock is
 * re-applied correctly when this one closes.
 */
export default function AppointmentModal({
  appointment,
  siblingCandidates = [],
  onClose,
  stacked = false,
  onMutated,
  allowClientProfileLink = true,
  onClientUpdated,
  onPaymentUpdated,
  onExtrasUpdated,
  catalogueServices,
  catalogueGroupHeaders,
}: Props) {
  const router = useRouter();

  // Internal "what content is rendered inside the shell" state. The
  // shell stays mounted across swaps so the backdrop / ESC handler /
  // scroll lock don't churn when the admin drills into a client
  // profile and back.
  const [view, setView] = useState<ModalView>('appointment');

  // The reschedule iframe is a heavy embed (full Cal booking flow), so
  // we keep it gated behind a separate boolean instead of cramming it
  // into ModalView. The shell still owns this state — when the embed
  // signals success (router.refresh + onClose), we drop straight out
  // of the modal rather than flashing the details view first.
  const [isRescheduling, setIsRescheduling] = useState(false);
  const [isChangingService, setIsChangingService] = useState(false);
  const [isCollectingPayment, setIsCollectingPayment] = useState(false);

  // Settlement UI reads this instead of the prop alone — parents often
  // hold a stale `selectedAppointment` until close/reopen, and
  // router.refresh() does not rewrite that client-side snapshot.
  const [livePayment, setLivePayment] = useState<TerminalPaymentSummary | null>(
    appointment.terminal_payment
  );
  const [liveExtras, setLiveExtras] = useState<Appointment[]>(
    () => appointment.extras ?? []
  );
  const [liveBookingTime, setLiveBookingTime] = useState(
    appointment.booking_time
  );
  const [liveEndTime, setLiveEndTime] = useState(appointment.end_time);
  const [liveChairMins, setLiveChairMins] = useState(
    appointment.chair_duration_mins ?? null
  );
  const [durationBusy, setDurationBusy] = useState(false);
  useEffect(() => {
    setLivePayment(appointment.terminal_payment);
  }, [appointment.id, appointment.terminal_payment]);
  useEffect(() => {
    setLiveExtras(appointment.extras ?? []);
    setLiveBookingTime(appointment.booking_time);
    setLiveEndTime(appointment.end_time);
    setLiveChairMins(appointment.chair_duration_mins ?? null);
  }, [appointment.id, appointment.extras, appointment.booking_time, appointment.end_time, appointment.chair_duration_mins]);

  const [addingExtra, setAddingExtra] = useState(false);
  const [extraBusy, setExtraBusy] = useState(false);
  const [extraError, setExtraError] = useState<string | null>(null);
  const [pickerServices, setPickerServices] = useState<
    ManualBookingServiceOption[]
  >(catalogueServices ?? []);
  const [pickerHeaders, setPickerHeaders] = useState<
    ManualBookingServiceGroupHeader[]
  >(catalogueGroupHeaders ?? []);
  const [settlementTargetId, setSettlementTargetId] = useState<string | null>(
    null
  );

  // Loading state for the No-show / Cancel status PATCH. We disable
  // BOTH buttons (not just the clicked one) while one request is in
  // flight — once the local DB write succeeds we router.refresh() and
  // onClose(), so a parallel second click would race the unmount.
  const [statusAction, setStatusAction] = useState<
    null | 'no-show' | 'canceled_by_admin'
  >(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusConfirm, setStatusConfirm] = useState<StatusConfirmKind | null>(
    null
  );
  const [calCancelNotice, setCalCancelNotice] = useState<string | null>(null);
  const [tipEdit, setTipEdit] = useState<{
    appointmentId: string;
    tipCents: number;
  } | null>(null);
  const [settlementConfirm, setSettlementConfirm] = useState<
    'cash' | 'complimentary' | 'undo' | null
  >(null);
  const [settlementNote, setSettlementNote] = useState('');
  const [settlementBusy, setSettlementBusy] = useState(false);
  const [settlementError, setSettlementError] = useState<string | null>(null);

  const applyLivePayment = (
    payment: TerminalPaymentSummary | null,
    appointmentIds?: string[],
    payments?: TerminalPaymentSummary[] | null
  ) => {
    const ids = appointmentIds?.length ? appointmentIds : [appointment.id];
    const next = withPatchedPayments(
      {
        ...appointment,
        terminal_payment: livePayment,
        extras: liveExtras,
      },
      ids,
      payment,
      payments
    );
    setLivePayment(next.terminal_payment);
    setLiveExtras(next.extras ?? []);
    onPaymentUpdated?.(payment, ids, payments);
    router.refresh();
    onMutated?.();
  };

  const commitVisit = (visit: Appointment) => {
    setLiveExtras(visit.extras ?? []);
    setLiveBookingTime(visit.booking_time);
    setLiveEndTime(visit.end_time);
    setLiveChairMins(visit.chair_duration_mins ?? null);
    onExtrasUpdated?.(visit.extras ?? [], visit);
    router.refresh();
    onMutated?.();
  };

  const commitExtras = (next: Appointment[]) => {
    setLiveExtras(next);
    onExtrasUpdated?.(next);
    router.refresh();
    onMutated?.();
  };

  const openExtraPicker = async () => {
    if (extraBusy) return;
    setExtraError(null);
    setAddingExtra(true);
    if (pickerServices.length > 0) return;
    try {
      const res = await fetch(
        `/api/admin/appointments/${appointment.id}/add-ons`,
        { cache: 'no-store' }
      );
      const data = (await res.json().catch(() => null)) as {
        services?: ManualBookingServiceOption[];
        groupHeaders?: ManualBookingServiceGroupHeader[];
        message?: string;
      } | null;
      if (!res.ok) {
        setExtraError(data?.message || `HTTP ${res.status}`);
        return;
      }
      setPickerServices(data?.services ?? []);
      setPickerHeaders(data?.groupHeaders ?? []);
    } catch (err) {
      setExtraError(err instanceof Error ? err.message : String(err));
    }
  };

  const addCatalogueExtra = async (service: ManualBookingServiceOption) => {
    if (extraBusy) return;
    setExtraBusy(true);
    setExtraError(null);
    try {
      const res = await fetch(
        `/api/admin/appointments/${appointment.id}/add-ons`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ eventTypeId: service.eventTypeId }),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        extra?: Appointment;
        appointment?: Appointment;
        message?: string;
        error?: string;
      } | null;
      if (!res.ok || !data?.extra) {
        setExtraError(data?.message || data?.error || `HTTP ${res.status}`);
        return;
      }
      if (data.appointment) {
        commitVisit(data.appointment);
      } else {
        commitExtras([...liveExtras, data.extra]);
      }
      setAddingExtra(false);
    } catch (err) {
      setExtraError(err instanceof Error ? err.message : String(err));
    } finally {
      setExtraBusy(false);
    }
  };

  const removeExtra = async (extraId: string) => {
    if (extraBusy) return;
    setExtraBusy(true);
    setExtraError(null);
    try {
      const res = await fetch(
        `/api/admin/appointments/${appointment.id}/add-ons/${extraId}`,
        { method: 'DELETE' }
      );
      const data = (await res.json().catch(() => null)) as {
        appointment?: Appointment;
        message?: string;
        error?: string;
      } | null;
      if (!res.ok) {
        setExtraError(data?.message || data?.error || `HTTP ${res.status}`);
        return;
      }
      if (data?.appointment) {
        commitVisit(data.appointment);
      } else {
        commitExtras(liveExtras.filter((extra) => extra.id !== extraId));
      }
    } catch (err) {
      setExtraError(err instanceof Error ? err.message : String(err));
    } finally {
      setExtraBusy(false);
    }
  };

  const canChargeNoShow =
    appointmentHasVaultedCard(
      appointment.status,
      appointment.stripe_customer_id
    ) &&
    appointment.service_price != null &&
    Number.isFinite(appointment.service_price) &&
    appointment.service_price > 0;

  const noShowFeeCents =
    canChargeNoShow && appointment.service_price != null
      ? penaltyAmountCents(appointment.service_price)
      : 0;

  const readOnly = isAppointmentReadOnly(appointment.status);

  const changeVisitLength = async (deltaMins: number) => {
    if (readOnly || durationBusy || extraBusy) return;
    const current = displayedChairDurationMins({
      chair_duration_mins: liveChairMins,
      booking_time: liveBookingTime,
      end_time: liveEndTime,
    });
    const next = current + deltaMins;
    if (next < CHAIR_DURATION_MIN_MIN || next > CHAIR_DURATION_MAX_MIN) return;
    setDurationBusy(true);
    setExtraError(null);
    try {
      const res = await fetch(
        `/api/admin/appointments/${appointment.id}/duration`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ durationMins: next }),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        appointment?: Appointment;
        message?: string;
        error?: string;
      } | null;
      if (!res.ok || !data?.appointment) {
        setExtraError(data?.message || data?.error || `HTTP ${res.status}`);
        return;
      }
      commitVisit(data.appointment);
    } catch (err) {
      setExtraError(err instanceof Error ? err.message : String(err));
    } finally {
      setDurationBusy(false);
    }
  };

  const submitStatusChange = async (
    next: AppointmentStatus,
    options?: { chargeNoShow?: boolean; sendSms?: boolean }
  ) => {
    if (statusAction !== null) return;

    setStatusAction(next === 'no-show' ? 'no-show' : 'canceled_by_admin');
    setStatusError(null);
    setStatusConfirm(null);

    try {
      const res = await fetch(
        `/api/admin/appointments/${appointment.id}/status`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            status: next,
            ...(next === 'no-show'
              ? { charge_no_show: options?.chargeNoShow === true }
              : {}),
            ...(next === 'canceled_by_admin'
              ? { send_sms: options?.sendSms !== false }
              : {}),
          }),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        message?: string;
        error?: string;
        cal_cancel_error?: string | null;
        no_show_charge?: {
          amount_cents?: number;
          currency?: string;
        } | null;
      } | null;

      if (!res.ok) {
        const msg =
          (data && typeof data === 'object' && data.message) ||
          (data && typeof data === 'object' && data.error) ||
          `HTTP ${res.status}`;
        const code = data && typeof data === 'object' ? data.error : undefined;
        setStatusError(
          code === 'card_declined' ||
            code === 'authentication_required' ||
            code === 'no_payment_method' ||
            code === 'no_vaulted_card'
            ? `Card charge failed: ${msg}`
            : msg
        );
        setStatusAction(null);
        return;
      }
      // Past visits: Cal rejects "already ended" and the confirm
      // dialog already said so — close quietly. Unexpected Cal
      // failures still get a styled notice instead of window.alert.
      if (data?.cal_cancel_error) {
        console.warn(
          '[AppointmentModal] cal cancel warning',
          data.cal_cancel_error
        );
        const expectedPastReject =
          appointmentHasEnded(appointment) &&
          /already ended/i.test(data.cal_cancel_error);
        if (!expectedPastReject) {
          setStatusConfirm(null);
          setStatusAction(null);
          setCalCancelNotice(data.cal_cancel_error);
          return;
        }
      }
      router.refresh();
      // Signal mutation to any list rendering this appointment so
      // it can refresh its own local copy (stale-while-revalidate).
      // Called BEFORE onClose so the parent can capture state
      // synchronously before this modal unmounts.
      onMutated?.();
      onClose();
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
      setStatusAction(null);
    }
  };

  const openStatusConfirm = (kind: StatusConfirmKind) => {
    if (statusAction !== null || settlementBusy || readOnly) return;
    setStatusError(null);
    setStatusConfirm(kind);
  };

  const openSettlementConfirm = (
    kind: 'cash' | 'complimentary' | 'undo',
    targetId: string = appointment.id
  ) => {
    if (statusAction !== null || settlementBusy || readOnly) return;
    setSettlementError(null);
    setSettlementNote('');
    setSettlementTargetId(targetId);
    setSettlementConfirm(kind);
  };

  const submitSettlement = async (
    additionalAppointmentIds: string[] = [],
    tipAmountCents = 0
  ) => {
    if (!settlementConfirm || settlementBusy) return;
    const targetId = settlementTargetId || appointment.id;
    setSettlementBusy(true);
    setSettlementError(null);
    try {
      const isUndo = settlementConfirm === 'undo';
      const res = await fetch(
        `/api/admin/appointments/${targetId}/settlement${
          isUndo ? '/undo' : ''
        }`,
        {
          method: isUndo ? 'POST' : 'POST',
          headers: isUndo ? undefined : { 'Content-Type': 'application/json' },
          body: isUndo
            ? undefined
            : JSON.stringify({
                method: settlementConfirm,
                note: settlementNote.trim() || undefined,
                additional_appointment_ids:
                  additionalAppointmentIds.length > 0
                    ? additionalAppointmentIds
                    : undefined,
                tip_amount_cents:
                  settlementConfirm === 'cash' ? tipAmountCents : undefined,
              }),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        message?: string;
        error?: string;
        payment?: TerminalPaymentSummary | null;
        payments?: TerminalPaymentSummary[] | null;
        client_no_show_flag?: boolean;
      } | null;
      if (!res.ok) {
        setSettlementError(
          data?.message || data?.error || `HTTP ${res.status}`
        );
        return;
      }
      setSettlementConfirm(null);
      setSettlementNote('');
      setSettlementTargetId(null);
      const relatedIds = [targetId, ...additionalAppointmentIds];
      applyLivePayment(
        isUndo
          ? null
          : data?.payment?.status === 'succeeded'
            ? data.payment
            : data?.payment ?? null,
        isUndo ? [targetId] : relatedIds,
        isUndo ? undefined : data?.payments
      );
      if (!isUndo && data?.client_no_show_flag === false) {
        onClientUpdated?.({
          phone: appointment.client_phone,
          email: appointment.client_email,
          no_show_flag: false,
        });
      }
    } catch (err) {
      setSettlementError(err instanceof Error ? err.message : String(err));
    } finally {
      setSettlementBusy(false);
    }
  };

  const submitTipEdit = async (tipAmountCents: number) => {
    if (!tipEdit || settlementBusy) return;
    setSettlementBusy(true);
    setSettlementError(null);
    try {
      const res = await fetch(
        `/api/admin/appointments/${tipEdit.appointmentId}/settlement/tip`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tip_amount_cents: tipAmountCents }),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        message?: string;
        error?: string;
        payment?: TerminalPaymentSummary | null;
      } | null;
      if (!res.ok || !data?.payment) {
        setSettlementError(
          data?.message || data?.error || `HTTP ${res.status}`
        );
        return;
      }
      applyLivePayment(data.payment, [tipEdit.appointmentId]);
      setTipEdit(null);
    } catch (err) {
      setSettlementError(err instanceof Error ? err.message : String(err));
    } finally {
      setSettlementBusy(false);
    }
  };

  // ESC to close. Bound at window so the modal closes regardless of
  // which child element has focus when the user hits the key. While
  // the reschedule embed is open we let the user bail with ESC too —
  // it's a less destructive "abort" than the explicit Back button.
  //
  // Stacking: each instance pushes its `onClose` onto `escStack`
  // on mount, and the keydown handler only fires for the topmost
  // entry. This means a stacked modal (e.g. an appointment opened
  // from inside a ClientProfileModal's history list) eats one ESC
  // press without also dismissing the modal underneath it.
  useEffect(() => {
    escStack.push(onClose);
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      if (escStack[escStack.length - 1] !== onClose) return;
      if (statusConfirm !== null) {
        setStatusConfirm(null);
        return;
      }
      if (settlementConfirm !== null) {
        setSettlementConfirm(null);
        return;
      }
      if (addingExtra) {
        setAddingExtra(false);
        return;
      }
      onClose();
    }
    window.addEventListener('keydown', onKey);
    return () => {
      const i = escStack.lastIndexOf(onClose);
      if (i >= 0) escStack.splice(i, 1);
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose, statusConfirm, settlementConfirm, addingExtra]);

  // Body scroll lock + restore. Snapshotting `previous` rather than
  // hard-coding '' on cleanup means we cooperate with any parent
  // modal that already locked overflow — when we close, the outer
  // lock survives instead of getting clobbered to "auto".
  // Lock both <html> and <body>: Cal's embed can scroll documentElement
  // via __scrollByDistance even when body overflow is hidden.
  useEffect(() => {
    const previousBody = document.body.style.overflow;
    const previousHtml = document.documentElement.style.overflow;
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previousBody;
      document.documentElement.style.overflow = previousHtml;
    };
  }, []);

  // The reschedule slot picker is taller than the details view but
  // does not need Cal embed width — keep it near the booking wizard.
  const cardWidthClass =
    isRescheduling || isChangingService ? 'max-w-xl' : 'max-w-lg';
  const cardHeightClass =
    isRescheduling || isChangingService
      ? 'h-[min(92vh,880px)] max-h-[calc(100dvh-1.25rem)]'
      : 'max-h-[90dvh]';
  const displayBookingNotes = clientBookingNotesForDisplay(
    appointment.booking_notes,
    appointment.service_description
  );
  const visitWithExtras: Appointment = {
    ...appointment,
    booking_time: liveBookingTime,
    end_time: liveEndTime,
    chair_duration_mins: liveChairMins,
    extras: liveExtras,
    extra_count: liveExtras.length,
  };
  const liveUnpaidExtras = unpaidExtras(visitWithExtras);
  const parentSettled = isAppointmentSettled(livePayment);
  const extrasQuotedCents = liveUnpaidExtras.reduce(
    (sum, extra) => sum + appointmentQuotedCents(extra),
    0
  );
  const parentQuotedCents = appointmentQuotedCents(appointment);
  const chargeTargetId = parentSettled
    ? (liveUnpaidExtras[0]?.id ?? appointment.id)
    : appointment.id;
  const forcedAdditionalIds = parentSettled
    ? liveUnpaidExtras.slice(1).map((extra) => extra.id)
    : liveUnpaidExtras.map((extra) => extra.id);
  const chargePrimaryCents = parentSettled
    ? appointmentQuotedCents(liveUnpaidExtras[0] ?? { service_price: 0 })
    : parentQuotedCents;
  const forcedAdditionalCents = parentSettled
    ? extrasQuotedCents - chargePrimaryCents
    : extrasQuotedCents;
  const unpaidChargeItems = parentSettled
    ? liveUnpaidExtras
    : [appointment, ...liveUnpaidExtras];
  const chargeLines: ChargeLine[] = unpaidChargeItems.map((item) => {
    const isExtra = Boolean(item.attached_to_appointment_id);
    return {
      id: item.id,
      label: appointmentServiceLabel(item),
      cents: appointmentQuotedCents(item),
      detail:
        unpaidChargeItems.length === 1 && !isExtra
          ? undefined
          : isExtra
            ? 'Extra · during this visit'
            : 'Scheduled service',
    };
  });
  const chargeTotalCents = chargeLines.reduce((sum, line) => sum + line.cents, 0);
  const canChargeVisit =
    unpaidChargeItems.length > 0 &&
    unpaidChargeItems.every((item) => appointmentQuotedCents(item) >= 0) &&
    unpaidChargeItems.some((item) => appointmentQuotedCents(item) > 0);

  return (
    <div
      className={`fixed inset-0 flex items-center justify-center overflow-hidden overscroll-none bg-stone-900/40 p-2.5 backdrop-blur-sm sm:p-4 ${
        stacked ? 'z-70' : 'z-60'
      }`}
      onClick={() => {
        if (statusConfirm) setStatusConfirm(null);
        else if (settlementConfirm) setSettlementConfirm(null);
        else onClose();
      }}
      onWheel={(e) => e.stopPropagation()}
      role="presentation"
    >
      <div
        className={`relative flex w-full ${cardWidthClass} ${cardHeightClass} flex-col overflow-hidden overscroll-contain rounded-2xl bg-[#FAF9F6] shadow-2xl transition-[max-width] duration-200`}
        onClick={(e) => e.stopPropagation()}
        onWheel={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={
          isRescheduling
            ? 'Reschedule appointment'
            : isChangingService
              ? 'Change service'
            : isCollectingPayment
              ? 'Collect appointment payment'
            : view === 'client'
              ? 'Client profile'
              : readOnly
                ? 'Appointment details (view only)'
                : 'Appointment details'
        }
      >
        {isRescheduling ? (
          <AdminRescheduleView
            appointment={appointment}
            initialServices={pickerServices}
            initialGroupHeaders={pickerHeaders}
            onBack={() => setIsRescheduling(false)}
            onClose={() => {
              onMutated?.();
              onClose();
            }}
          />
        ) : isChangingService ? (
          <ChangeServiceView
            appointment={appointment}
            initialServices={pickerServices}
            initialGroupHeaders={pickerHeaders}
            onBack={() => setIsChangingService(false)}
            onClose={() => {
              onMutated?.();
              onClose();
            }}
          />
        ) : isCollectingPayment ? (
          <TerminalChargeView
            appointment={appointment}
            siblingCandidates={siblingCandidates}
            chargeAppointmentId={chargeTargetId}
            includedVisitIds={forcedAdditionalIds}
            includedQuotedCents={Math.max(0, forcedAdditionalCents)}
            baseQuotedCents={chargePrimaryCents}
            chargeLines={chargeLines}
            onBack={() => setIsCollectingPayment(false)}
            onDone={onClose}
            onPaid={(payment, relatedIds, payments) => {
              applyLivePayment(payment, relatedIds, payments);
            }}
            onNoShowFlagCleared={() => {
              onClientUpdated?.({
                phone: appointment.client_phone,
                email: appointment.client_email,
                no_show_flag: false,
              });
            }}
          />
        ) : view === 'client' && allowClientProfileLink ? (
          <ClientProfileModal
            appointment={appointment}
            backLabel="Appointment"
            onBack={() => setView('appointment')}
            onClose={onClose}
            onClientUpdated={onClientUpdated}
          />
        ) : (
          <>
            <ModalHeader appointment={appointment} onClose={onClose} />

            <div className="flex-1 overflow-y-auto px-6 py-6">
              <div className="flex flex-col gap-4">
                <ClientBox
                  appointment={appointment}
                  onOpenProfile={
                    allowClientProfileLink
                      ? () => setView('client')
                      : undefined
                  }
                />
                {displayBookingNotes ? (
                  <BookingNotesBox notes={displayBookingNotes} />
                ) : null}
                <DateTimeBox appointment={visitWithExtras} />
                <ServiceBox appointment={appointment} />
                {!readOnly || liveExtras.length > 0 ? (
                <VisitExtrasBox
                  extras={liveExtras}
                  chairMins={displayedChairDurationMins({
                    chair_duration_mins: liveChairMins,
                    booking_time: liveBookingTime,
                    end_time: liveEndTime,
                  })}
                  catalogueMins={appointment.catalogue_duration_mins ?? null}
                  parentLabel={appointmentServiceLabel(appointment)}
                  timeRangeLabel={
                    liveBookingTime
                      ? formatStudioClockRange(
                          parseISO(liveBookingTime),
                          liveEndTime ? parseISO(liveEndTime) : null
                        )
                      : null
                  }
                  readOnly={readOnly}
                  busy={extraBusy || durationBusy}
                  error={extraError}
                  adding={addingExtra}
                  services={pickerServices}
                  groupHeaders={pickerHeaders}
                  onStartAdd={() => void openExtraPicker()}
                  onCancelAdd={() => {
                    if (extraBusy) return;
                    setAddingExtra(false);
                    setExtraError(null);
                  }}
                  onSelectService={(service) => void addCatalogueExtra(service)}
                  onRemove={(extraId) => void removeExtra(extraId)}
                  onStepDuration={(delta) => void changeVisitLength(delta)}
                />
                ) : null}
                {!readOnly ? (
                  <>
                    {parentSettled && livePayment ? (
                      <PaymentBox
                        payment={livePayment}
                        onUndo={
                          livePayment?.payment_kind === 'cash' ||
                          livePayment?.payment_kind === 'complimentary'
                            ? () => openSettlementConfirm('undo', appointment.id)
                            : undefined
                        }
                        onEditTip={
                          livePayment?.payment_kind === 'cash'
                            ? () =>
                                setTipEdit({
                                  appointmentId: appointment.id,
                                  tipCents: livePayment.tip_amount_cents,
                                })
                            : undefined
                        }
                        undoBusy={settlementBusy}
                      />
                    ) : (
                      <UnsettledPaymentBox
                        lines={chargeLines}
                        totalCents={chargeTotalCents}
                        canCharge={canChargeVisit}
                        busy={settlementBusy || statusAction !== null || extraBusy}
                        onCharge={() => setIsCollectingPayment(true)}
                        onMarkCash={() =>
                          openSettlementConfirm('cash', chargeTargetId)
                        }
                        onMarkComplimentary={() =>
                          openSettlementConfirm(
                            'complimentary',
                            chargeTargetId
                          )
                        }
                      />
                    )}
                    {parentSettled
                      ? liveExtras.map((extra) =>
                          isAppointmentSettled(extra.terminal_payment) &&
                          extra.terminal_payment ? (
                            <PaymentBox
                              key={extra.id}
                              payment={extra.terminal_payment}
                              heading={`${appointmentServiceLabel(extra)} · done during this visit`}
                              onUndo={
                                extra.terminal_payment.payment_kind ===
                                  'cash' ||
                                extra.terminal_payment.payment_kind ===
                                  'complimentary'
                                  ? () =>
                                      openSettlementConfirm('undo', extra.id)
                                  : undefined
                              }
                              onEditTip={
                                extra.terminal_payment.payment_kind === 'cash'
                                  ? () =>
                                      setTipEdit({
                                        appointmentId: extra.id,
                                        tipCents:
                                          extra.terminal_payment
                                            ?.tip_amount_cents ?? 0,
                                      })
                                  : undefined
                              }
                              undoBusy={settlementBusy}
                            />
                          ) : null
                        )
                      : null}
                    {parentSettled && liveUnpaidExtras.length > 0 ? (
                      <UnsettledPaymentBox
                        lines={chargeLines}
                        totalCents={chargeTotalCents}
                        caption="New extra · done during this visit"
                        canCharge={canChargeVisit}
                        busy={
                          settlementBusy || statusAction !== null || extraBusy
                        }
                        onCharge={() => setIsCollectingPayment(true)}
                        onMarkCash={() =>
                          openSettlementConfirm('cash', chargeTargetId)
                        }
                        onMarkComplimentary={() =>
                          openSettlementConfirm(
                            'complimentary',
                            chargeTargetId
                          )
                        }
                      />
                    ) : null}
                  </>
                ) : livePayment?.status === 'succeeded' ? (
                  <PaymentBox payment={livePayment} />
                ) : null}
              </div>
            </div>

            {readOnly ? (
              <ReadOnlyFooter status={appointment.status} />
            ) : (
              <ActionFooter
                canReschedule
                onReschedule={() => setIsRescheduling(true)}
                canChangeService={canChangeAppointmentService({
                  status: appointment.status,
                  booking_time: liveBookingTime,
                  attached_to_appointment_id:
                    appointment.attached_to_appointment_id,
                  payment: livePayment,
                })}
                onChangeService={() => setIsChangingService(true)}
                onNoShow={() => openStatusConfirm('no-show')}
                onCancel={() => openStatusConfirm('cancel')}
                statusAction={statusAction}
                statusError={statusError || settlementError}
              />
            )}

            {!readOnly && settlementConfirm && (
              <SettlementConfirmDialog
                kind={settlementConfirm}
                appointment={appointment}
                siblingCandidates={siblingCandidates}
                amountCents={
                  settlementConfirm === 'undo' ? 0 : chargePrimaryCents
                }
                chargeLines={
                  settlementConfirm === 'undo' ? [] : chargeLines
                }
                forcedAdditionalIds={
                  settlementConfirm === 'undo' ? [] : forcedAdditionalIds
                }
                forcedAdditionalCents={
                  settlementConfirm === 'undo' ? 0 : Math.max(0, forcedAdditionalCents)
                }
                note={settlementNote}
                onNoteChange={setSettlementNote}
                busy={settlementBusy}
                error={settlementError}
                onDismiss={() => {
                  if (settlementBusy) return;
                  setSettlementConfirm(null);
                  setSettlementError(null);
                  setSettlementTargetId(null);
                }}
                onConfirm={(extraIds, tipAmountCents) =>
                  void submitSettlement(
                    settlementConfirm === 'undo'
                      ? []
                      : [...forcedAdditionalIds, ...extraIds],
                    tipAmountCents
                  )
                }
              />
            )}

            {!readOnly && tipEdit && (
              <CashTipEditDialog
                initialCents={tipEdit.tipCents}
                busy={settlementBusy}
                error={settlementError}
                onDismiss={() => {
                  if (settlementBusy) return;
                  setTipEdit(null);
                  setSettlementError(null);
                }}
                onConfirm={(cents) => void submitTipEdit(cents)}
              />
            )}

            {!readOnly && statusConfirm && (
              <StatusActionConfirmDialog
                kind={statusConfirm}
                clientName={clientDisplayName(
                  appointment.client_first_name,
                  appointment.client_last_name
                )}
                bookingHasEnded={appointmentHasEnded(appointment)}
                canChargeNoShow={canChargeNoShow}
                noShowFeeCents={noShowFeeCents}
                busy={statusAction !== null}
                onDismiss={() => setStatusConfirm(null)}
                onConfirmNoShow={(charge) =>
                  submitStatusChange('no-show', { chargeNoShow: charge })
                }
                onConfirmCancel={(sendSms) =>
                  submitStatusChange('canceled_by_admin', { sendSms })
                }
              />
            )}

            {calCancelNotice && (
              <CalCancelNoticeDialog
                message={calCancelNotice}
                onAcknowledge={() => {
                  setCalCancelNotice(null);
                  router.refresh();
                  onMutated?.();
                  onClose();
                }}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}

// ─── SUBCOMPONENTS ─────────────────────────────────────────────────────────

function ModalHeader({
  appointment,
  onClose,
}: {
  appointment: Appointment;
  onClose: () => void;
}) {
  // The header eyebrow uses the status pill colour so a cancelled /
  // no-show booking reads as such at a glance, even before the editor
  // notices the strikethrough on the service line below.
  const status = (appointment.status || '').toLowerCase();
  const { label: statusLabel, tone } = describeHeaderStatus(status);

  return (
    <div className="relative flex items-center justify-between border-b border-stone-200 bg-[#FAF9F6] px-6 py-4">
      <div>
        <p
          className={`text-[10px] font-medium uppercase tracking-[0.28em] ${tone}`}
        >
          {statusLabel}
        </p>
        <h2 className="font-serif text-2xl text-stone-900">Appointment</h2>
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label="Close"
        className="inline-flex h-8 w-8 items-center justify-center rounded-full text-stone-500 transition-colors hover:bg-stone-100 hover:text-stone-900"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}

/**
 * Wrapper for each detail box. Uses the exact spec the user called
 * out: `p-4 border border-stone-200 rounded-lg bg-white`. The
 * heading row sits inside the box so each card is self-contained
 * (label-on-top-then-content), which keeps the modal scanable when
 * the descriptions get long.
 */
function DetailBox({
  label,
  icon,
  children,
}: {
  label: string;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-lg border border-stone-200 bg-white p-4">
      <div className="mb-3 flex items-center gap-2 text-[10px] font-medium uppercase tracking-[0.22em] text-stone-500">
        {icon}
        {label}
      </div>
      {children}
    </div>
  );
}

function ClientBox({
  appointment,
  onOpenProfile,
}: {
  appointment: Appointment;
  onOpenProfile?: () => void;
}) {
  const name = clientDisplayName(
    appointment.client_first_name,
    appointment.client_last_name
  );

  // The name turns into a clickable entry-point to ClientProfileModal
  // when we have a phone to identify the client by. Without a phone
  // we render the name as plain text — the CRM is phone-keyed and
  // wouldn't know which row to load (an appointment without a phone
  // is a legacy / web-form booking we never associated with a real
  // CRM record). When onOpenProfile is omitted (opened from an
  // existing client profile), the name stays plain text too.
  const canOpenProfile =
    Boolean(appointment.client_phone) && onOpenProfile !== undefined;

  return (
    <DetailBox label="Client" icon={<Scissors className="h-3 w-3" />}>
      {canOpenProfile ? (
        <button
          type="button"
          onClick={onOpenProfile}
          className="group inline-flex items-baseline gap-1.5 text-left font-serif text-xl leading-tight text-stone-900 underline-offset-4 transition-colors hover:text-stone-600 hover:underline"
        >
          <span>{name}</span>
          <ChevronRight className="h-4 w-4 self-center text-stone-400 transition-transform group-hover:translate-x-0.5" />
        </button>
      ) : (
        <p className="font-serif text-xl leading-tight text-stone-900">
          {name}
        </p>
      )}

      <div className="mt-3 space-y-1.5 text-sm">
        {/*
          Phone is shown whenever we have it. Wrapped in a tel: link
          so a click in a desktop browser opens the OS handler (e.g.
          FaceTime / Skype) and on mobile dials directly. Quietly
          hidden when null so the box shrinks rather than rendering
          an empty row.
        */}
        {appointment.client_phone && (
          <a
            href={`tel:${appointment.client_phone}`}
            className="flex items-center gap-2 text-stone-700 transition-colors hover:text-stone-900"
          >
            <Phone className="h-3.5 w-3.5 text-stone-400" />
            <span className="font-mono text-[13px]">
              {appointment.client_phone}
            </span>
          </a>
        )}

        {/*
          Email is conditional per spec — when the booking came through
          without one (Cal allows email-optional on org accounts, and
          legacy rows from before we required phone don't have one
          either), we omit the row entirely so the box naturally
          shrinks rather than showing an empty label.
        */}
        {appointment.client_email && (
          <a
            href={`mailto:${appointment.client_email}`}
            className="flex items-center gap-2 text-stone-700 transition-colors hover:text-stone-900"
          >
            <Mail className="h-3.5 w-3.5 text-stone-400" />
            <span className="text-[13px]">{appointment.client_email}</span>
          </a>
        )}

        {!appointment.client_phone && !appointment.client_email && (
          <p className="text-xs italic text-stone-400">
            No contact details on file.
          </p>
        )}
      </div>
    </DetailBox>
  );
}

function BookingNotesBox({ notes }: { notes: string }) {
  return (
    <DetailBox label="Booking notes" icon={<MessageSquare className="h-3 w-3" />}>
      <p className="whitespace-pre-wrap text-sm leading-relaxed text-stone-700">
        {notes}
      </p>
    </DetailBox>
  );
}

function DateTimeBox({ appointment }: { appointment: Appointment }) {
  const start = appointment.booking_time
    ? parseISO(appointment.booking_time)
    : null;
  const end = appointment.end_time ? parseISO(appointment.end_time) : null;

  // Three possible shapes:
  //   • full range  → "Monday, May 25, 2026 • 8:00 AM – 9:30 AM"
  //   • start only  → "Monday, May 25, 2026 • 8:00 AM"
  //   • no times    → "Time not scheduled" (legacy rows, shouldn't
  //                   normally happen in our flow but defensive)
  const hasStart = start && !Number.isNaN(start.getTime());
  const hasEnd = end && !Number.isNaN(end.getTime());

  return (
    <DetailBox label="Date & Time" icon={<Calendar className="h-3 w-3" />}>
      {hasStart ? (
        <>
          <p className="font-serif text-lg leading-tight text-stone-900">
            {formatStudioDateLong(start!)}
          </p>
          <p className="mt-2 flex items-center gap-2 text-sm text-stone-700">
            <Clock className="h-3.5 w-3.5 text-stone-400" />
            {formatStudioClockRange(start!, hasEnd ? end : null)}
          </p>
        </>
      ) : (
        <p className="text-sm italic text-stone-400">Time not scheduled.</p>
      )}
    </DetailBox>
  );
}

function ServiceBox({ appointment }: { appointment: Appointment }) {
  // Use the duration-aware label so a bare "Classic" appointment
  // reads as "Classic 2 Week Fill" in the modal, matching the
  // calendar / list view the editor clicked through from. Strips
  // Cal's "between X and Y" suffix the same way.
  const title = appointmentServiceLabel(appointment);
  const description = appointment.service_description;
  const price = appointment.service_price;
  const color = getServiceColor(appointment);

  return (
    <DetailBox label="Service" icon={<Scissors className="h-3 w-3" />}>
      {/*
        Service header laid out like the public homepage's
        .service-header: name + (optional) description on the left,
        price stacked on the right. Mirrors the wording / spacing the
        editor sees on the live site so the modal acts as a "preview
        of what the client booked" rather than a separate vocabulary.
      */}
      <div className="grid grid-cols-[1fr_auto] items-start gap-3">
        <div className="min-w-0">
          <p className="flex items-center gap-2 font-serif text-lg leading-tight text-stone-900">
            {color ? (
              <span
                className="inline-block h-3.5 w-3.5 shrink-0 rounded-sm ring-1 ring-stone-900/10"
                style={{ backgroundColor: color.accent }}
                title="Calendar colour"
                aria-hidden="true"
              />
            ) : null}
            {title}
          </p>
          {description && (
            <p className="mt-2 line-clamp-4 text-sm italic leading-relaxed text-stone-500">
              {description}
            </p>
          )}
        </div>
        {/*
          Price hidden when null. Matches the public site's "$165" /
          "$12.50" style (whole dollars when integer, two-decimal
          otherwise). DollarSign icon + the number share the same
          font weight so they read as one unit at a glance.
        */}
        {price !== null && (
          <p className="inline-flex items-center gap-0.5 font-serif text-lg text-stone-900">
            <DollarSign className="h-4 w-4 text-stone-400" />
            {formatPrice(price)}
          </p>
        )}
      </div>
    </DetailBox>
  );
}

function VisitExtrasBox({
  extras,
  chairMins,
  catalogueMins,
  parentLabel,
  timeRangeLabel,
  readOnly,
  busy,
  error,
  adding,
  services,
  groupHeaders,
  onStartAdd,
  onCancelAdd,
  onSelectService,
  onRemove,
  onStepDuration,
}: {
  extras: Appointment[];
  chairMins: number;
  catalogueMins: number | null;
  parentLabel: string;
  timeRangeLabel: string | null;
  readOnly: boolean;
  busy: boolean;
  error: string | null;
  adding: boolean;
  services: ManualBookingServiceOption[];
  groupHeaders: ManualBookingServiceGroupHeader[];
  onStartAdd: () => void;
  onCancelAdd: () => void;
  onSelectService: (service: ManualBookingServiceOption) => void;
  onRemove: (id: string) => void;
  onStepDuration: (deltaMins: number) => void;
}) {
  const canShorten = chairMins - CHAIR_DURATION_STEP_MIN >= CHAIR_DURATION_MIN_MIN;
  const canLengthen = chairMins + CHAIR_DURATION_STEP_MIN <= CHAIR_DURATION_MAX_MIN;
  const extraLines = extras.map((extra) => ({
    extra,
    mins:
      typeof extra.catalogue_duration_mins === 'number' &&
      Number.isFinite(extra.catalogue_duration_mins) &&
      extra.catalogue_duration_mins > 0
        ? Math.round(extra.catalogue_duration_mins)
        : null,
  }));
  const extraSum = extraLines.reduce((sum, line) => sum + (line.mins ?? 0), 0);
  const parentMins =
    catalogueMins != null && catalogueMins > 0 ? Math.round(catalogueMins) : null;
  const catalogueTotal =
    parentMins != null ? parentMins + extraSum : extraSum > 0 ? extraSum : null;
  const adjustedMins =
    catalogueTotal != null && catalogueTotal !== chairMins
      ? chairMins - catalogueTotal
      : 0;
  const showAddUp = extras.length > 0 || (parentMins != null && parentMins !== chairMins);

  return (
    <div className="rounded-lg border border-stone-200 bg-white p-4">
      <p className="text-[10px] font-medium uppercase tracking-[0.22em] text-stone-500">
        Visit length
      </p>
      <div className="mt-3 flex items-center gap-3">
        {!readOnly ? (
          <button
            type="button"
            onClick={() => onStepDuration(-CHAIR_DURATION_STEP_MIN)}
            disabled={busy || !canShorten}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-stone-200 text-stone-700 transition-colors hover:bg-stone-50 disabled:opacity-40"
            aria-label={`Shorten visit by ${CHAIR_DURATION_STEP_MIN} minutes`}
          >
            <Minus className="h-3.5 w-3.5" />
          </button>
        ) : null}
        <div className="min-w-0 flex-1">
          <p className="font-serif text-lg text-stone-900">
            {formatChairDurationLabel(chairMins)}
          </p>
          {timeRangeLabel ? (
            <p className="mt-0.5 flex items-center gap-1.5 text-xs text-stone-500">
              <Clock className="h-3 w-3" />
              {timeRangeLabel}
            </p>
          ) : null}
        </div>
        {!readOnly ? (
          <button
            type="button"
            onClick={() => onStepDuration(CHAIR_DURATION_STEP_MIN)}
            disabled={busy || !canLengthen}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-stone-200 text-stone-700 transition-colors hover:bg-stone-50 disabled:opacity-40"
            aria-label={`Lengthen visit by ${CHAIR_DURATION_STEP_MIN} minutes`}
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </div>
      {showAddUp ? (
        <dl className="mt-3 space-y-1.5 rounded-md bg-stone-50 px-3 py-2.5 text-xs text-stone-600">
          {parentMins != null ? (
            <div className="flex items-baseline justify-between gap-3">
              <dt className="min-w-0 truncate">{parentLabel}</dt>
              <dd className="shrink-0 tabular-nums text-stone-800">
                {formatChairDurationLabel(parentMins)}
              </dd>
            </div>
          ) : null}
          {extraLines.map(({ extra, mins }) => (
            <div
              key={extra.id}
              className="flex items-baseline justify-between gap-3"
            >
              <dt className="min-w-0 truncate">
                + {appointmentServiceLabel(extra)}
              </dt>
              <dd className="shrink-0 tabular-nums text-stone-800">
                {mins != null ? formatChairDurationLabel(mins) : '—'}
              </dd>
            </div>
          ))}
          {adjustedMins !== 0 ? (
            <div className="flex items-baseline justify-between gap-3">
              <dt>{adjustedMins > 0 ? 'Added buffer' : 'Finished early'}</dt>
              <dd className="shrink-0 tabular-nums text-stone-800">
                {adjustedMins > 0 ? '+' : '−'}
                {formatChairDurationLabel(Math.abs(adjustedMins))}
              </dd>
            </div>
          ) : null}
          <div className="flex items-baseline justify-between gap-3 border-t border-stone-200/80 pt-1.5 font-medium text-stone-800">
            <dt>In the chair</dt>
            <dd className="shrink-0 tabular-nums">
              {formatChairDurationLabel(chairMins)}
            </dd>
          </div>
        </dl>
      ) : (
        <p className="mt-1 text-xs text-stone-500">
          Shorten or extend the chair block. Later public slots stay free when you cut time.
        </p>
      )}

      <div className="mt-4 flex items-center justify-between gap-3 border-t border-stone-100 pt-4">
        <p className="text-[10px] font-medium uppercase tracking-[0.22em] text-stone-500">
          Extras
        </p>
        {!readOnly && !adding ? (
          <button
            type="button"
            onClick={onStartAdd}
            disabled={busy}
            className="inline-flex items-center gap-1 text-[10px] font-medium uppercase tracking-[0.16em] text-stone-600 transition-colors hover:text-stone-900 disabled:opacity-50"
          >
            <Plus className="h-3 w-3" />
            Add extra
          </button>
        ) : null}
      </div>
      <p className="mt-1 text-xs text-stone-500">Done during this visit.</p>
      {extras.length === 0 && !adding ? (
        <p className="mt-3 text-sm italic text-stone-400">No extras yet.</p>
      ) : (
        <ul className="mt-3 divide-y divide-stone-100">
          {extras.map((extra) => {
            const settled = isAppointmentSettled(extra.terminal_payment);
            return (
              <li
                key={extra.id}
                className="flex items-start justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-stone-900">
                    {appointmentServiceLabel(extra)}
                  </p>
                  <p className="mt-0.5 text-xs text-stone-500">
                    {typeof extra.catalogue_duration_mins === 'number' &&
                    extra.catalogue_duration_mins > 0
                      ? `${formatChairDurationLabel(Math.round(extra.catalogue_duration_mins))} · `
                      : ''}
                    {extra.service_price != null
                      ? `$${formatPrice(extra.service_price)}`
                      : 'No price'}
                    {settled
                      ? ` · ${settlementLabel(extra.terminal_payment?.payment_kind)}`
                      : ' · Unpaid'}
                  </p>
                </div>
                {!readOnly && !settled ? (
                  <button
                    type="button"
                    onClick={() => onRemove(extra.id)}
                    disabled={busy}
                    aria-label={`Remove ${appointmentServiceLabel(extra)}`}
                    className="rounded-md p-1.5 text-stone-400 transition-colors hover:bg-rose-50 hover:text-rose-700 disabled:opacity-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {adding ? (
        <div className="mt-3 rounded-xl border border-stone-200 bg-[#FAF9F6] p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <p className="text-[10px] font-medium uppercase tracking-[0.18em] text-stone-500">
              Studio services
            </p>
            <button
              type="button"
              onClick={onCancelAdd}
              disabled={busy}
              className="text-[10px] font-medium uppercase tracking-[0.16em] text-stone-500 hover:text-stone-800 disabled:opacity-50"
            >
              Close
            </button>
          </div>
          {busy ? (
            <p className="flex items-center gap-2 text-sm text-stone-500">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Adding extra…
            </p>
          ) : (
            <ManualBookingServicePicker
              services={services}
              groupHeaders={groupHeaders}
              selectedService={null}
              onSelectService={onSelectService}
            />
          )}
        </div>
      ) : null}
      {error ? (
        <p className="mt-2 text-sm text-rose-700" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function settlementLabel(kind: AppointmentPaymentKind | null | undefined): string {
  if (kind === 'cash') return 'Paid cash';
  if (kind === 'complimentary') return 'Complimentary';
  return 'Paid in person';
}

function isOnlinePrepaidPayment(payment: TerminalPaymentSummary): boolean {
  return (
    payment.status === 'succeeded' &&
    payment.payment_kind === 'service_payment' &&
    !payment.reader_id &&
    Boolean(payment.payment_intent_id)
  );
}

function PaymentBox({
  payment,
  heading,
  onUndo,
  onEditTip,
  undoBusy,
}: {
  payment: TerminalPaymentSummary;
  heading?: string;
  onUndo?: () => void;
  onEditTip?: () => void;
  undoBusy?: boolean;
}) {
  const isComp = payment.payment_kind === 'complimentary';
  const isCash = payment.payment_kind === 'cash';
  const isOnlinePrepaid = isOnlinePrepaidPayment(payment);

  return (
    <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2">
          <span className="flex h-8 w-8 items-center justify-center rounded-full bg-emerald-100 text-emerald-700">
            <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
          </span>
          <div>
            <p className="text-[10px] font-medium uppercase tracking-[0.22em] text-emerald-700">
              {heading
                ? heading
                : isOnlinePrepaid
                  ? 'Paid online'
                  : settlementLabel(payment.payment_kind)}
            </p>
            <p className="text-sm text-emerald-950">
              {isComp
                ? 'No charge · settled without payment'
                : isOnlinePrepaid
                  ? `Service ${formatCentsUsd(payment.base_amount_cents)}${
                      payment.tip_amount_cents > 0
                        ? ` + ${formatCentsUsd(payment.tip_amount_cents)} tip`
                        : ''
                    } · Card at booking`
                  : `Service ${formatCentsUsd(payment.base_amount_cents)}${
                      payment.tip_amount_cents > 0
                        ? ` + ${formatCentsUsd(payment.tip_amount_cents)} tip`
                        : isCash
                          ? ' · Cash'
                          : ' · No tip'
                    }`}
            </p>
            {payment.note ? (
              <p className="mt-1 text-xs text-emerald-800/80">{payment.note}</p>
            ) : null}
          </div>
        </div>
        <p className="font-serif text-xl text-emerald-950">
          {isComp ? 'Comp' : formatCentsUsd(payment.total_amount_cents)}
        </p>
      </div>
      {(onUndo && !isOnlinePrepaid) || (isCash && onEditTip) ? (
        <div className="mt-3 flex items-center gap-4">
          {isCash && onEditTip ? (
            <button
              type="button"
              onClick={onEditTip}
              disabled={undoBusy}
              className="text-xs font-medium uppercase tracking-[0.16em] text-emerald-800/80 transition-colors hover:text-emerald-950 disabled:opacity-50"
            >
              Edit tip
            </button>
          ) : null}
          {onUndo && !isOnlinePrepaid ? (
            <button
              type="button"
              onClick={onUndo}
              disabled={undoBusy}
              className="text-xs font-medium uppercase tracking-[0.16em] text-emerald-800/80 transition-colors hover:text-emerald-950 disabled:opacity-50"
            >
              {undoBusy ? 'Undoing…' : 'Undo settlement'}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

type ChargeLine = {
  id: string;
  label: string;
  cents: number;
  detail?: string;
};

function ChargeBreakdown({
  lines,
  totalCents,
  heading,
  className = 'mt-3',
}: {
  lines: ChargeLine[];
  totalCents: number;
  heading?: string;
  className?: string;
}) {
  if (lines.length === 0) return null;
  const showTotal = lines.length > 1;
  return (
    <div className={className}>
      {heading ? (
        <p className="text-[10px] font-medium uppercase tracking-[0.2em] text-stone-500">
          {heading}
        </p>
      ) : null}
      <ul
        className={`${heading ? 'mt-2' : ''} divide-y divide-stone-100 overflow-hidden rounded-xl border border-stone-200 bg-white text-left`}
      >
        {lines.map((line) => (
          <li
            key={line.id}
            className="flex items-start justify-between gap-3 px-3 py-2.5"
          >
            <span className="min-w-0">
              <span className="block text-sm font-medium text-stone-900">
                {line.label}
              </span>
              {line.detail ? (
                <span className="block text-xs text-stone-500">{line.detail}</span>
              ) : null}
            </span>
            <span className="shrink-0 text-sm text-stone-800">
              {formatCentsUsd(line.cents)}
            </span>
          </li>
        ))}
        {showTotal ? (
          <li className="flex items-center justify-between gap-3 bg-stone-50 px-3 py-2.5">
            <span className="text-sm font-semibold text-stone-900">Total</span>
            <span className="text-sm font-semibold text-stone-900">
              {formatCentsUsd(totalCents)}
            </span>
          </li>
        ) : null}
      </ul>
    </div>
  );
}

function UnsettledPaymentBox({
  canCharge,
  busy,
  onCharge,
  onMarkCash,
  onMarkComplimentary,
  lines = [],
  totalCents = 0,
  caption,
}: {
  canCharge: boolean;
  busy: boolean;
  onCharge: () => void;
  onMarkCash: () => void;
  onMarkComplimentary: () => void;
  lines?: ChargeLine[];
  totalCents?: number;
  caption?: string;
}) {
  return (
    <div className="rounded-lg border border-stone-200 bg-white p-4">
      <p className="text-xs font-medium text-stone-700">Payment</p>
      <p className="mt-1 text-sm text-stone-600">
        {caption || 'Choose how this appointment was settled.'}
      </p>
      <ChargeBreakdown lines={lines} totalCents={totalCents} />
      <div className="mt-3 grid grid-cols-3 gap-2">
        <button
          type="button"
          onClick={onCharge}
          disabled={!canCharge || busy}
          title={
            canCharge
              ? 'Send this service payment to the Stripe Terminal.'
              : 'Cannot charge — this appointment has no service price.'
          }
          className="flex flex-col items-center gap-1.5 rounded-[10px] border border-stone-200 bg-stone-50 px-2 py-3 text-stone-900 transition-colors hover:bg-stone-100 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <CreditCard className="h-4 w-4" />
          <span className="text-[10px] font-semibold uppercase tracking-[0.12em]">
            Charge
          </span>
        </button>
        <button
          type="button"
          onClick={onMarkCash}
          disabled={!canCharge || busy}
          title={
            canCharge
              ? 'Mark this appointment paid in cash'
              : 'Cannot mark cash — this appointment has no service price.'
          }
          className="flex flex-col items-center gap-1.5 rounded-[10px] border border-stone-200 bg-stone-50 px-2 py-3 text-stone-900 transition-colors hover:bg-stone-100 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <DollarSign className="h-4 w-4" />
          <span className="text-[10px] font-semibold uppercase tracking-[0.12em]">
            Cash
          </span>
        </button>
        <button
          type="button"
          onClick={onMarkComplimentary}
          disabled={busy}
          title="Mark this appointment complimentary with no charge"
          className="flex flex-col items-center gap-1.5 rounded-[10px] border border-stone-200 bg-stone-50 px-2 py-3 text-stone-900 transition-colors hover:bg-stone-100 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Heart className="h-4 w-4" />
          <span className="text-[10px] font-semibold uppercase tracking-[0.12em]">
            Comp
          </span>
        </button>
      </div>
    </div>
  );
}

function ActionFooter({
  canReschedule,
  onReschedule,
  canChangeService,
  onChangeService,
  onNoShow,
  onCancel,
  statusAction,
  statusError,
}: {
  canReschedule: boolean;
  onReschedule: () => void;
  canChangeService: boolean;
  onChangeService: () => void;
  onNoShow: () => void;
  onCancel: () => void;
  statusAction: null | 'no-show' | 'canceled_by_admin';
  statusError: string | null;
}) {
  const busy = statusAction !== null;

  return (
    <div className="border-t border-stone-200 bg-white">
      {statusError && (
        <div className="border-b border-rose-200 bg-rose-50 px-6 py-2 text-xs text-rose-800">
          Couldn&rsquo;t update — {statusError}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2 px-6 py-4">
        {canChangeService ? (
          <button
            type="button"
            onClick={onChangeService}
            disabled={busy}
            className="rounded-full border border-stone-200 bg-white px-4 py-2 text-xs font-medium uppercase tracking-[0.18em] text-stone-700 transition-colors hover:bg-stone-100 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-white"
          >
            Change service
          </button>
        ) : null}
        <button
          type="button"
          onClick={onReschedule}
          disabled={!canReschedule || busy}
          title={
            canReschedule
              ? undefined
              : 'Cannot reschedule this appointment.'
          }
          className="rounded-full border border-stone-200 bg-white px-4 py-2 text-xs font-medium uppercase tracking-[0.18em] text-stone-700 transition-colors hover:bg-stone-100 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-white"
        >
          Reschedule
        </button>
        <button
          type="button"
          onClick={onNoShow}
          disabled={busy}
          title="Mark this appointment as a no-show"
          className="inline-flex items-center gap-1.5 rounded-full border border-amber-200 bg-white px-4 py-2 text-xs font-medium uppercase tracking-[0.18em] text-amber-700 transition-colors hover:bg-amber-50 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-white"
        >
          {statusAction === 'no-show' ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Flag className="h-3.5 w-3.5" />
          )}
          No-show
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          title="Cancel this appointment"
          className="inline-flex items-center gap-1.5 rounded-full border border-rose-200 bg-white px-4 py-2 text-xs font-medium uppercase tracking-[0.18em] text-rose-700 transition-colors hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-white"
        >
          {statusAction === 'canceled_by_admin' ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <X className="h-3.5 w-3.5" />
          )}
          Cancel
        </button>
      </div>
    </div>
  );
}

/**
 * Map the row's raw status text to a header eyebrow label + colour
 * tone. Centralised so the four lifecycle states render with
 * consistent vocabulary across the modal header (here) and the
 * client-profile history badges. Unknown / legacy values render as
 * a neutral "Booking" — better than throwing on an unrecognised
 * string from the DB.
 */
function describeHeaderStatus(status: string): {
  label: string;
  tone: string;
} {
  switch (status) {
    case 'canceled_by_admin':
      return { label: 'Cancelled by you', tone: 'text-rose-700' };
    case 'canceled_by_client':
      return { label: 'Cancelled by client', tone: 'text-amber-700' };
    case 'canceled_by_client_late':
      return {
        label: 'Late cancel (fee charged)',
        tone: 'text-amber-800',
      };
    case 'no-show':
      return { label: 'No-show', tone: 'text-stone-500' };
    case 'canceled_by_system':
      return { label: 'Cancelled by system', tone: 'text-stone-500' };
    case 'confirmed':
    default:
      return { label: 'Booking', tone: 'text-stone-500' };
  }
}

function ReadOnlyFooter({ status }: { status: string | null }) {
  const { label } = describeHeaderStatus((status || '').toLowerCase());
  return (
    <div className="border-t border-stone-200 bg-stone-50 px-6 py-4 text-center">
      <p className="text-[10px] font-medium uppercase tracking-[0.22em] text-stone-500">
        View only
      </p>
      <p className="mt-1 text-sm text-stone-600">
        This booking is closed ({label.toLowerCase()}) and can&apos;t be
        changed here.
      </p>
    </div>
  );
}

interface TerminalApiPayload {
  payment?: TerminalPaymentSummary | null;
  payments?: TerminalPaymentSummary[] | null;
  client_no_show_flag?: boolean;
  reader?: {
    id?: string;
    label?: string;
    status?: string | null;
    action_status?: string | null;
  };
  error?: string;
  message?: string;
}

type SameDayVisit = {
  id: string;
  booking_time: string | null;
  end_time: string | null;
  service_name: string | null;
  quoted_service_price_cents: number | null;
  service_price: number | null;
};

function visitQuotedCents(visit: SameDayVisit): number {
  if (visit.quoted_service_price_cents != null) {
    const raw = Number(visit.quoted_service_price_cents);
    if (Number.isSafeInteger(raw) && raw >= 0) return raw;
  }
  if (visit.service_price != null && Number.isFinite(visit.service_price)) {
    return Math.round(visit.service_price * 100);
  }
  return 0;
}

function phoneDigits(raw: string | null | undefined): string {
  return (raw || '').replace(/\D/g, '');
}

function phonesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const da = phoneDigits(a);
  const db = phoneDigits(b);
  if (!da || !db) return false;
  return da === db || da.endsWith(db) || db.endsWith(da);
}

function displayNameKey(row: {
  client_first_name?: string | null;
  client_last_name?: string | null;
}): string {
  const first = (row.client_first_name || '').trim().toLowerCase();
  const last = (row.client_last_name || '').trim().toLowerCase();
  return `${first} ${last}`.trim();
}

function isSameClientVisit(a: Appointment, b: Appointment): boolean {
  if (phonesMatch(a.client_phone, b.client_phone)) return true;
  const ea = (a.client_email || '').trim().toLowerCase();
  const eb = (b.client_email || '').trim().toLowerCase();
  if (ea && eb && ea === eb) return true;
  const na = displayNameKey(a);
  const nb = displayNameKey(b);
  return Boolean(na && na === nb);
}

function sameDayUnsettledFromList(
  primary: Appointment,
  candidates: Appointment[]
): SameDayVisit[] {
  return candidates
    .filter((row) => {
      if (row.id === primary.id) return false;
      if (row.attached_to_appointment_id) return false;
      if ((row.status || '').toLowerCase() !== 'confirmed') return false;
      if (row.terminal_payment?.status === 'succeeded') return false;
      if (
        row.terminal_payment?.payment_kind === 'service_payment' &&
        (row.terminal_payment.status === 'pending' ||
          row.terminal_payment.status === 'processing')
      ) {
        return false;
      }
      if (!primary.booking_time || !row.booking_time) return false;
      if (!isSameStudioDay(primary.booking_time, row.booking_time)) return false;
      return isSameClientVisit(primary, row);
    })
    .map((row) => ({
      id: row.id,
      booking_time: row.booking_time,
      end_time: row.end_time,
      service_name: row.service_name,
      quoted_service_price_cents:
        row.service_price == null ? null : Math.round(row.service_price * 100),
      service_price: row.service_price,
    }))
    .sort((a, b) => (a.booking_time || '').localeCompare(b.booking_time || ''));
}

function useSameDayUnsettled(
  appointment: Appointment,
  candidates: Appointment[]
) {
  const [siblings, setSiblings] = useState<SameDayVisit[]>(() =>
    sameDayUnsettledFromList(appointment, candidates)
  );
  const [selectedExtraIds, setSelectedExtraIds] = useState<string[]>([]);

  useEffect(() => {
    const local = sameDayUnsettledFromList(appointment, candidates);
    setSiblings(local);
    let disposed = false;
    void (async () => {
      try {
        const res = await fetch(
          `/api/admin/appointments/${appointment.id}/same-day-unsettled`,
          { cache: 'no-store' }
        );
        const data = (await res.json().catch(() => null)) as {
          appointments?: SameDayVisit[];
        } | null;
        if (disposed) return;
        if (res.ok && (data?.appointments?.length ?? 0) > 0) {
          setSiblings(data?.appointments ?? []);
        } else {
          setSiblings(local);
        }
      } catch {
        if (!disposed) setSiblings(local);
      }
    })();
    return () => {
      disposed = true;
    };
  }, [appointment, candidates]);

  function toggleExtra(id: string) {
    setSelectedExtraIds((current) =>
      current.includes(id)
        ? current.filter((value) => value !== id)
        : [...current, id]
    );
  }

  return { siblings, selectedExtraIds, toggleExtra };
}

function SameDayVisitChecklist({
  siblings,
  selectedExtraIds,
  onToggle,
  disabled,
}: {
  siblings: SameDayVisit[];
  selectedExtraIds: string[];
  onToggle: (id: string) => void;
  disabled?: boolean;
}) {
  if (siblings.length === 0) return null;

  return (
    <div className="mt-5 w-full max-w-sm text-left">
      <p className="text-[10px] font-medium uppercase tracking-[0.2em] text-stone-500">
        Also today
      </p>
      <p className="mt-1 text-xs text-stone-500">
        Optionally include other unpaid appointments for this client.
      </p>
      <ul className="mt-2 divide-y divide-stone-100 overflow-hidden rounded-xl border border-stone-200 bg-white">
        {siblings.map((visit) => {
          const time = visit.booking_time
            ? formatStudioClockRange(
                parseISO(visit.booking_time),
                visit.end_time ? parseISO(visit.end_time) : null
              )
            : 'Scheduled';
          const checked = selectedExtraIds.includes(visit.id);
          return (
            <li key={visit.id}>
              <label
                className={`flex cursor-pointer items-start gap-3 px-3 py-2.5 ${
                  disabled ? 'cursor-not-allowed opacity-60' : ''
                }`}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={disabled}
                  onChange={() => onToggle(visit.id)}
                  className="mt-1 h-4 w-4 rounded border-stone-300 text-stone-900"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-stone-900">
                    {appointmentServiceLabel(visit)}
                  </span>
                  <span className="block text-xs text-stone-500">{time}</span>
                </span>
                <span className="shrink-0 text-sm text-stone-700">
                  {formatCentsUsd(visitQuotedCents(visit))}
                </span>
              </label>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function TerminalChargeView({
  appointment,
  siblingCandidates = [],
  chargeAppointmentId,
  includedVisitIds = [],
  includedQuotedCents = 0,
  baseQuotedCents,
  chargeLines = [],
  onBack,
  onDone,
  onPaid,
  onNoShowFlagCleared,
}: {
  appointment: Appointment;
  siblingCandidates?: Appointment[];
  chargeAppointmentId?: string;
  includedVisitIds?: string[];
  includedQuotedCents?: number;
  baseQuotedCents?: number;
  chargeLines?: ChargeLine[];
  onBack: () => void;
  onDone: () => void;
  onPaid: (
    payment: TerminalPaymentSummary,
    relatedIds: string[],
    payments?: TerminalPaymentSummary[] | null
  ) => void;
  onNoShowFlagCleared?: () => void;
}) {
  const chargeId = chargeAppointmentId || appointment.id;
  const [payment, setPayment] = useState<TerminalPaymentSummary | null>(
    chargeId === appointment.id ? appointment.terminal_payment : null
  );
  const [groupedPayments, setGroupedPayments] = useState<
    TerminalPaymentSummary[] | null
  >(null);
  const [reader, setReader] = useState<
    TerminalApiPayload['reader'] | null
  >(null);
  const [busy, setBusy] = useState<'start' | 'retry' | 'cancel' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showAttemptResult, setShowAttemptResult] = useState(false);
  const [discountPercent, setDiscountPercent] =
    useState<TerminalDiscountPercent>(0);
  const [amountMode, setAmountMode] = useState<'discount' | 'custom'>(
    'discount'
  );
  const [customDollars, setCustomDollars] = useState(() =>
    formatCentsAsDollarInput(
      (baseQuotedCents ??
        (appointment.service_price == null
          ? 0
          : Math.round(appointment.service_price * 100))) + includedQuotedCents
    )
  );
  const paidNotified = useRef(false);
  const flagNotified = useRef(false);
  const noteClearedFlag = (flag: boolean | undefined) => {
    if (flag !== false || flagNotified.current) return;
    flagNotified.current = true;
    onNoShowFlagCleared?.();
  };
  const { siblings, selectedExtraIds, toggleExtra } = useSameDayUnsettled(
    appointment,
    siblingCandidates
  );
  const otherVisits = siblings.filter(
    (visit) => !chargeLines.some((line) => line.id === visit.id)
  );
  const primaryQuotedCents =
    baseQuotedCents ??
    (appointment.service_price == null
      ? 0
      : Math.round(appointment.service_price * 100));
  const thisVisitQuotedCents =
    chargeLines.length > 0
      ? chargeLines.reduce((sum, line) => sum + line.cents, 0)
      : primaryQuotedCents + includedQuotedCents;
  const quotedCents =
    thisVisitQuotedCents +
    otherVisits
      .filter((visit) => selectedExtraIds.includes(visit.id))
      .reduce((sum, visit) => sum + visitQuotedCents(visit), 0);
  const customCents = parseDollarsToCents(customDollars);

  useEffect(() => {
    if (amountMode !== 'custom') {
      setCustomDollars(formatCentsAsDollarInput(quotedCents));
    }
  }, [amountMode, quotedCents]);
  const amountCents =
    amountMode === 'custom'
      ? customCents ?? 0
      : applyTerminalDiscount(quotedCents, discountPercent);
  const additionalIds = [
    ...new Set([...includedVisitIds, ...selectedExtraIds]),
  ];
  const relatedIds = [chargeId, ...additionalIds];
  const clientName = clientDisplayName(
    appointment.client_first_name,
    appointment.client_last_name
  );
  const serviceLabel = appointmentServiceLabel(appointment);
  const active =
    (payment?.payment_kind === 'service_payment' || !payment?.payment_kind) &&
    (payment?.status === 'pending' || payment?.status === 'processing');

  useEffect(() => {
    if (payment?.status !== 'succeeded' || paidNotified.current) return;
    paidNotified.current = true;
    onPaid(payment, relatedIds, groupedPayments);
  }, [payment, onPaid, relatedIds, groupedPayments]);

  useEffect(() => {
    if (!active || !payment?.payment_intent_id) return;
    let disposed = false;

    const check = async () => {
      try {
        const res = await fetch(
          `/api/admin/appointments/${chargeId}/terminal-payment`,
          { cache: 'no-store' }
        );
        const data = (await res.json().catch(() => null)) as
          | TerminalApiPayload
          | null;
        if (disposed) return;
        if (data?.payment) {
          setPayment(data.payment);
          if (data.payments) setGroupedPayments(data.payments);
          noteClearedFlag(data.client_no_show_flag);
          if (
            data.payment.status === 'failed' ||
            data.payment.status === 'canceled'
          ) {
            setShowAttemptResult(true);
          }
        }
        if (data?.reader) setReader(data.reader);
        if (!res.ok && data?.message) setError(data.message);
      } catch {
        // A transient polling failure must not interrupt an active reader.
      }
    };

    void check();
    const timer = window.setInterval(check, 1500);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [active, chargeId, payment?.payment_intent_id]);

  async function runAction(kind: 'start' | 'retry' | 'cancel') {
    if (busy) return;
    setBusy(kind);
    setError(null);
    if (kind !== 'cancel') setShowAttemptResult(false);
    const suffix =
      kind === 'start'
        ? ''
        : kind === 'retry'
          ? '/retry'
          : '/cancel';
    try {
      const res = await fetch(
        `/api/admin/appointments/${chargeId}/terminal-payment${suffix}`,
        {
          method: 'POST',
          ...(kind === 'start'
            ? {
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(
                  amountMode === 'custom'
                    ? {
                        custom_amount_cents: amountCents,
                        additional_appointment_ids:
                          additionalIds.length > 0 ? additionalIds : undefined,
                      }
                    : {
                        discount_percent: discountPercent,
                        additional_appointment_ids:
                          additionalIds.length > 0 ? additionalIds : undefined,
                      }
                ),
              }
            : {}),
        }
      );
      const data = (await res.json().catch(() => null)) as
        | TerminalApiPayload
        | null;
      if (data?.payment) {
        setPayment(data.payment);
        if (data.payments) setGroupedPayments(data.payments);
        noteClearedFlag(data.client_no_show_flag);
        const staleRetryRequired =
          kind === 'start' && data.error === 'retry_required';
        if (
          !staleRetryRequired &&
          (data.payment.status === 'failed' ||
            data.payment.status === 'canceled')
        ) {
          setShowAttemptResult(true);
        }
      }
      if (data?.reader) setReader(data.reader);
      if (!res.ok) {
        // Legacy servers returned retry_required for a prior failed attempt —
        // automatically re-send instead of flashing the stale cancel error.
        if (kind === 'start' && data?.error === 'retry_required') {
          setBusy(null);
          await runAction('retry');
          return;
        }
        const recoverable =
          data?.error === 'payment_in_progress' ||
          data?.error === 'already_paid';
        if (!recoverable || !data?.payment) {
          setError(data?.message || data?.error || `HTTP ${res.status}`);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error');
    } finally {
      setBusy(null);
    }
  }

  const isPaid = payment?.status === 'succeeded';
  const isFailed = showAttemptResult && payment?.status === 'failed';
  const isCanceled = showAttemptResult && payment?.status === 'canceled';
  const displayTotal = isPaid
    ? payment.total_amount_cents
    : payment?.base_amount_cents || amountCents;
  const canStart =
    amountMode === 'custom'
      ? isValidTerminalCustomAmountCents(customCents)
      : amountCents >= 50;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between border-b border-stone-200 px-5 py-4">
        <button
          type="button"
          onClick={onBack}
          disabled={busy === 'cancel'}
          className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1.5 text-xs font-medium uppercase tracking-[0.16em] text-stone-600 transition-colors hover:bg-stone-100 disabled:opacity-50"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Appointment
        </button>
        <p className="text-[10px] font-medium uppercase tracking-[0.24em] text-stone-500">
          Stripe Terminal
          </p>
        <button
          type="button"
          onClick={isPaid ? onDone : onBack}
          className="inline-flex h-8 w-8 items-center justify-center rounded-full text-stone-500 transition-colors hover:bg-stone-100 hover:text-stone-900"
          aria-label={isPaid ? 'Done' : 'Close payment'}
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-8 text-center">
        {isPaid ? (
          <>
            <span className="flex h-14 w-14 items-center justify-center rounded-full bg-emerald-100 text-emerald-700">
              <CheckCircle2 className="h-7 w-7" />
            </span>
            <p className="mt-4 text-[10px] font-medium uppercase tracking-[0.28em] text-emerald-700">
              Payment complete
            </p>
            <h2 className="mt-1 font-serif text-3xl text-stone-900">
              {formatCentsUsd(displayTotal)}
            </h2>
            <p className="mt-2 text-sm text-stone-600">
              {serviceLabel} for {clientName}
            </p>

            <div className="mt-6 w-full max-w-sm divide-y divide-stone-100 rounded-xl border border-stone-200 bg-white px-4 text-sm">
              <div className="flex justify-between py-3 text-stone-600">
                <span>Service</span>
                <span>{formatCentsUsd(payment.base_amount_cents)}</span>
            </div>
              <div className="flex justify-between py-3 text-stone-600">
                <span>Tip</span>
                <span>{formatCentsUsd(payment.tip_amount_cents)}</span>
              </div>
              <div className="flex justify-between py-3 font-medium text-stone-900">
                <span>Total paid</span>
                <span>{formatCentsUsd(payment.total_amount_cents)}</span>
              </div>
            </div>
            {payment.note ? (
              <p className="mt-3 max-w-sm text-xs text-stone-500">
                {payment.note}
              </p>
            ) : null}

                <button
                  type="button"
              onClick={onDone}
              className="mt-6 rounded-full bg-stone-900 px-6 py-2.5 text-xs font-medium uppercase tracking-[0.18em] text-white transition-colors hover:bg-stone-800"
                >
              Done
                </button>
          </>
        ) : active ? (
          <>
            <span className="relative flex h-16 w-16 items-center justify-center rounded-full border border-stone-200 bg-white text-stone-700">
              <Wifi className="h-6 w-6" />
              <span className="absolute inset-0 animate-ping rounded-full border border-stone-300 opacity-40" />
            </span>
            <p className="mt-5 text-[10px] font-medium uppercase tracking-[0.28em] text-stone-500">
              Sent to reader
            </p>
            <h2 className="mt-1 font-serif text-2xl text-stone-900">
              Waiting for {clientName}
            </h2>
            <p className="mt-2 max-w-sm text-sm leading-relaxed text-stone-600">
              The S710 will ask for a tip, then the client can tap, insert, or
              swipe their card.
            </p>
            <div className="mt-5 inline-flex items-center gap-2 rounded-full border border-stone-200 bg-white px-4 py-2 text-sm text-stone-700">
              <Loader2 className="h-4 w-4 animate-spin" />
              {formatCentsUsd(payment?.base_amount_cents || amountCents)} before
              tip
            </div>
            {reader?.label ? (
              <p className="mt-2 text-xs text-stone-400">
                {reader.label} · {reader.status || 'connecting'}
              </p>
            ) : null}
                <button
                  type="button"
              onClick={() => void runAction('cancel')}
              disabled={busy !== null}
              className="mt-6 rounded-full border border-stone-200 bg-white px-4 py-2 text-xs font-medium uppercase tracking-[0.16em] text-stone-600 transition-colors hover:bg-stone-50 disabled:opacity-50"
                >
              {busy === 'cancel' ? 'Canceling…' : 'Cancel payment'}
                </button>
          </>
        ) : (
          <>
            <span
              className={`flex h-14 w-14 items-center justify-center rounded-full ${
                isFailed || isCanceled
                  ? 'bg-amber-100 text-amber-800'
                  : 'bg-stone-100 text-stone-700'
              }`}
            >
              {isFailed || isCanceled ? (
                <RefreshCw className="h-6 w-6" />
              ) : (
                <CreditCard className="h-6 w-6" />
              )}
            </span>
            <p className="mt-4 text-[10px] font-medium uppercase tracking-[0.28em] text-stone-500">
              {isFailed
                ? 'Payment not completed'
                : isCanceled
                  ? 'Payment canceled'
                  : 'In-person payment'}
            </p>
            <h2 className="mt-1 font-serif text-3xl text-stone-900">
              {formatCentsUsd(
                isFailed
                  ? payment?.base_amount_cents || amountCents
                  : amountCents
              )}
            </h2>
            {amountMode === 'custom' && !isFailed ? (
              <p className="mt-1 text-sm text-stone-500">
                Custom amount
                {quotedCents > 0 ? (
                  <>
                    <span className="mx-1.5">·</span>
                    quoted {formatCentsUsd(quotedCents)}
                  </>
                ) : null}
              </p>
            ) : discountPercent > 0 && !isFailed ? (
              <p className="mt-1 text-sm text-stone-500">
                <span className="line-through">
                  {formatCentsUsd(quotedCents)}
                </span>
                <span className="mx-1.5">·</span>
                {discountPercent}% off
              </p>
            ) : null}
            <p className="mt-2 text-sm text-stone-600">
              {selectedExtraIds.length > 0
                ? `This visit + ${selectedExtraIds.length} other ${
                    selectedExtraIds.length === 1 ? 'appointment' : 'appointments'
                  } for ${clientName}`
                : chargeLines.length > 1
                  ? `This visit for ${clientName}`
                  : `${serviceLabel} for ${clientName}`}
            </p>

            {!isFailed &&
            (chargeLines.length > 1 || otherVisits.length > 0) ? (
              <ChargeBreakdown
                heading="This visit"
                lines={
                  chargeLines.length > 0
                    ? chargeLines
                    : [
                        {
                          id: appointment.id,
                          label: serviceLabel,
                          cents: thisVisitQuotedCents,
                          detail: 'Scheduled service',
                        },
                      ]
                }
                totalCents={thisVisitQuotedCents}
                className="mt-5 w-full max-w-sm"
              />
            ) : null}

            {!isFailed ? (
              <SameDayVisitChecklist
                siblings={otherVisits}
                selectedExtraIds={selectedExtraIds}
                onToggle={toggleExtra}
                disabled={busy !== null}
              />
            ) : null}

            {!isFailed && selectedExtraIds.length > 0 ? (
              <div className="mt-3 flex w-full max-w-sm items-center justify-between rounded-xl border border-stone-200 bg-stone-50 px-3 py-2.5 text-sm font-semibold text-stone-900">
                <span>Charge</span>
                <span>{formatCentsUsd(quotedCents)}</span>
                    </div>
            ) : null}

            {!isFailed ? (
              <div className="mt-5 w-full max-w-sm">
                <p className="text-[10px] font-medium uppercase tracking-[0.2em] text-stone-500">
                  Amount
                </p>
                <div
                  className="mt-2 grid grid-cols-5 gap-1.5"
                  role="group"
                  aria-label="Charge amount"
                >
                  {TERMINAL_DISCOUNT_PERCENTS.map((percent) => {
                    const selected =
                      amountMode === 'discount' && discountPercent === percent;
                    return (
                    <button
                        key={percent}
                      type="button"
                      onClick={() => {
                          setAmountMode('discount');
                          setDiscountPercent(percent);
                        }}
                        disabled={busy !== null}
                        className={`rounded-full border px-1.5 py-2 text-[11px] font-medium transition-colors disabled:opacity-50 ${
                          selected
                            ? 'border-stone-900 bg-stone-900 text-white'
                            : 'border-stone-200 bg-white text-stone-700 hover:bg-stone-50'
                        }`}
                      >
                        {percent === 0 ? 'Full' : `${percent}%`}
                    </button>
                    );
                  })}
                    <button
                      type="button"
                    onClick={() => {
                      setAmountMode('custom');
                      if (!customDollars.trim()) {
                        setCustomDollars(formatCentsAsDollarInput(quotedCents));
                      }
                    }}
                    disabled={busy !== null}
                    className={`rounded-full border px-1.5 py-2 text-[11px] font-medium transition-colors disabled:opacity-50 ${
                      amountMode === 'custom'
                        ? 'border-stone-900 bg-stone-900 text-white'
                        : 'border-stone-200 bg-white text-stone-700 hover:bg-stone-50'
                    }`}
                  >
                    Custom
                    </button>
                  </div>
                {amountMode === 'custom' ? (
                  <label className="mt-3 block text-left">
                    <span className="text-[10px] font-medium uppercase tracking-[0.16em] text-stone-500">
                      Charge amount (USD)
                    </span>
                    <div className="relative mt-1.5">
                      <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-sm text-stone-400">
                        $
                      </span>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={customDollars}
                        onChange={(e) => setCustomDollars(e.target.value)}
                        disabled={busy !== null}
                        className="w-full rounded-lg border border-stone-200 bg-white py-2.5 pl-7 pr-3 text-sm text-stone-900 outline-none focus:border-stone-400 disabled:opacity-50"
                        placeholder="0.00"
                        aria-label="Custom charge amount in dollars"
                      />
                </div>
                    {customDollars.trim() &&
                    !isValidTerminalCustomAmountCents(customCents) ? (
                      <p className="mt-1.5 text-xs text-rose-700">
                        Enter an amount between $0.50 and $10,000.00
                      </p>
                    ) : null}
                  </label>
                ) : null}
            </div>
            ) : null}

            <p className="mt-4 max-w-sm text-xs leading-relaxed text-stone-500">
              {isFailed
                ? 'Retry sends the same amount to the reader again. Cancel first if you need a different amount.'
                : 'Choose full price, a discount, or a custom amount. The reader will still offer tip options.'}
            </p>

            {(error || (showAttemptResult && payment?.failure_message)) && (
              <div
                role="alert"
                className="mt-5 w-full max-w-sm rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800"
              >
                {error || payment?.failure_message}
          </div>
        )}

            <button
              type="button"
              onClick={() =>
                void runAction(
                  payment?.status === 'failed' ? 'retry' : 'start'
                )
              }
              disabled={
                busy !== null ||
                (payment?.status === 'failed' ? false : !canStart)
              }
              className="mt-6 inline-flex items-center gap-2 rounded-full bg-stone-900 px-6 py-2.5 text-xs font-medium uppercase tracking-[0.18em] text-white transition-colors hover:bg-stone-800 disabled:opacity-50"
            >
              {busy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : isFailed ? (
                <RefreshCw className="h-4 w-4" />
              ) : (
                <CreditCard className="h-4 w-4" />
              )}
              {busy
                ? 'Sending…'
                : isFailed
                  ? 'Try reader again'
                  : 'Send to terminal'}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function SettlementConfirmDialog({
  kind,
  appointment,
  siblingCandidates = [],
  amountCents,
  chargeLines = [],
  forcedAdditionalIds = [],
  forcedAdditionalCents = 0,
  note,
  onNoteChange,
  busy,
  error,
  onDismiss,
  onConfirm,
}: {
  kind: 'cash' | 'complimentary' | 'undo';
  appointment: Appointment;
  siblingCandidates?: Appointment[];
  amountCents: number;
  chargeLines?: ChargeLine[];
  forcedAdditionalIds?: string[];
  forcedAdditionalCents?: number;
  note: string;
  onNoteChange: (value: string) => void;
  busy: boolean;
  error: string | null;
  onDismiss: () => void;
  onConfirm: (additionalAppointmentIds: string[], tipAmountCents: number) => void;
}) {
  const [leftTip, setLeftTip] = useState(false);
  const [tipDollars, setTipDollars] = useState('');
  const tipCents = leftTip ? parseDollarsToCents(tipDollars) : 0;
  const tipInvalid =
    kind === 'cash' &&
    leftTip &&
    (tipCents == null || tipCents <= 0 || tipCents > 1_000_000);
  const { siblings, selectedExtraIds, toggleExtra } = useSameDayUnsettled(
    appointment,
    siblingCandidates
  );
  const otherVisits = siblings.filter(
    (visit) => !chargeLines.some((line) => line.id === visit.id)
  );
  const extraQuoted = otherVisits
    .filter((visit) => selectedExtraIds.includes(visit.id))
    .reduce((sum, visit) => sum + visitQuotedCents(visit), 0);
  const thisVisitTotal =
    chargeLines.length > 0
      ? chargeLines.reduce((sum, line) => sum + line.cents, 0)
      : amountCents + forcedAdditionalCents;
  const cashTotal = thisVisitTotal + extraQuoted;
  const siblingCount = selectedExtraIds.length;
  const title =
    kind === 'undo'
      ? 'Undo settlement?'
      : kind === 'cash'
        ? 'Mark as paid cash?'
        : 'Mark as complimentary?';
  const body =
    kind === 'undo'
      ? 'This clears the cash or complimentary mark so you can charge or settle again.'
      : kind === 'cash'
        ? siblingCount > 0
          ? `Record ${formatCentsUsd(cashTotal)} for this visit plus ${siblingCount} other ${
              siblingCount === 1 ? 'appointment' : 'appointments'
            } as paid in cash. No card charge will be sent to the Terminal.`
          : `Record ${formatCentsUsd(cashTotal)} as paid in cash. No card charge will be sent to the Terminal.`
        : siblingCount > 0
          ? `Mark this visit plus ${siblingCount} other ${
              siblingCount === 1 ? 'appointment' : 'appointments'
            } settled with no charge.`
          : 'Mark this appointment settled with no charge. Useful for friends, trades, or gifts.';

  return (
    <div
      className="absolute inset-0 z-10 flex items-center justify-center bg-stone-900/50 p-4 backdrop-blur-[2px]"
      onClick={onDismiss}
      role="dialog"
      aria-modal="true"
      aria-labelledby="settlement-confirm-title"
    >
      <div
        className="w-full max-w-md overflow-hidden rounded-2xl border border-stone-200/80 bg-[#FAF9F6] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-6 pt-6">
          <h2
            id="settlement-confirm-title"
            className="font-serif text-2xl text-stone-900"
          >
            {title}
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-stone-600">{body}</p>
          {kind === 'cash' ? (
            <div className="mt-4 rounded-xl border border-stone-200 bg-white px-3 py-3">
              <label className="flex items-start gap-3">
                <input
                  type="checkbox"
                  checked={leftTip}
                  disabled={busy}
                  onChange={(e) => setLeftTip(e.target.checked)}
                  className="mt-0.5 h-4 w-4 accent-stone-900"
                />
                <span>
                  <span className="block text-sm font-medium text-stone-900">
                    They left a tip
                  </span>
                  <span className="mt-0.5 block text-xs leading-relaxed text-stone-500">
                    Add the amount they gave you. It is saved with this cash payment.
                  </span>
                </span>
              </label>
              {leftTip ? (
                <label className="mt-3 block">
                  <span className="text-[10px] font-medium uppercase tracking-[0.18em] text-stone-500">
                    Tip amount
                  </span>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={tipDollars}
                    onChange={(e) => setTipDollars(e.target.value)}
                    disabled={busy}
                    placeholder="10.00"
                    className="mt-1.5 w-full rounded-xl border border-stone-200 bg-white px-3 py-2.5 text-sm text-stone-800 outline-none transition focus:border-stone-400"
                  />
                  {tipInvalid ? (
                    <span className="mt-1.5 block text-xs text-rose-700">
                      Enter a tip greater than $0, up to $10,000.
                    </span>
                  ) : tipCents && tipCents > 0 ? (
                    <span className="mt-2 block text-sm font-medium text-stone-900">
                      Tip {formatCentsUsd(tipCents)} · Cash total{' '}
                      {formatCentsUsd(cashTotal + tipCents)}
                    </span>
                  ) : null}
                </label>
              ) : null}
            </div>
          ) : null}
          {kind !== 'undo' ? (
            <label className="mt-4 block">
              <span className="text-[10px] font-medium uppercase tracking-[0.18em] text-stone-500">
                Note (optional)
              </span>
              <input
                type="text"
                value={note}
                onChange={(e) => onNoteChange(e.target.value)}
                maxLength={500}
                disabled={busy}
                placeholder="Friend, trade, gift…"
                className="mt-1.5 w-full rounded-xl border border-stone-200 bg-white px-3 py-2.5 text-sm text-stone-800 outline-none transition focus:border-stone-400"
              />
            </label>
          ) : null}
          {kind !== 'undo' && chargeLines.length > 0 ? (
            <ChargeBreakdown
              heading="This visit"
              lines={chargeLines}
              totalCents={thisVisitTotal}
              className="mt-4"
            />
          ) : null}
          {kind !== 'undo' ? (
            <SameDayVisitChecklist
              siblings={otherVisits}
              selectedExtraIds={selectedExtraIds}
              onToggle={toggleExtra}
              disabled={busy}
            />
          ) : null}
          {kind !== 'undo' && selectedExtraIds.length > 0 ? (
            <div className="mt-3 flex items-center justify-between rounded-xl border border-stone-200 bg-stone-50 px-3 py-2.5 text-sm font-semibold text-stone-900">
              <span>Charge</span>
              <span>{formatCentsUsd(cashTotal)}</span>
            </div>
          ) : null}
          {error ? (
            <p className="mt-3 text-sm text-rose-700" role="alert">
              {error}
            </p>
          ) : null}
          </div>
        <div className="mt-6 flex items-center justify-end gap-2 border-t border-stone-200 bg-white px-6 py-4">
          <button
            type="button"
            onClick={onDismiss}
            disabled={busy}
            className="rounded-full px-4 py-2 text-xs font-medium uppercase tracking-[0.16em] text-stone-500 transition-colors hover:bg-stone-100 disabled:opacity-50"
          >
            Back
          </button>
          <button
            type="button"
            onClick={() =>
              onConfirm(
                kind === 'undo' ? [] : selectedExtraIds,
                kind === 'cash' && tipCents ? tipCents : 0
              )
            }
            disabled={busy || tipInvalid}
            className="inline-flex items-center gap-1.5 rounded-full bg-stone-900 px-4 py-2 text-xs font-medium uppercase tracking-[0.16em] text-white transition-colors hover:bg-stone-800 disabled:opacity-50"
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            {kind === 'undo'
              ? 'Undo'
              : kind === 'cash'
                ? 'Mark cash'
                : 'Mark complimentary'}
          </button>
      </div>
      </div>
    </div>
  );
}

function CashTipEditDialog({
  initialCents,
  busy,
  error,
  onDismiss,
  onConfirm,
}: {
  initialCents: number;
  busy: boolean;
  error: string | null;
  onDismiss: () => void;
  onConfirm: (tipAmountCents: number) => void;
}) {
  const [tipDollars, setTipDollars] = useState(
    initialCents > 0 ? formatCentsAsDollarInput(initialCents) : ''
  );
  const tipCents = parseDollarsToCents(tipDollars);
  const tipInvalid =
    tipDollars.trim().length > 0 &&
    (tipCents == null || tipCents < 0 || tipCents > 1_000_000);

  return (
    <div
      className="absolute inset-0 z-10 flex items-center justify-center bg-stone-900/50 p-4 backdrop-blur-[2px]"
      onClick={busy ? undefined : onDismiss}
      role="dialog"
      aria-modal="true"
      aria-labelledby="cash-tip-edit-title"
    >
      <div
        className="w-full max-w-md overflow-hidden rounded-2xl border border-stone-200/80 bg-[#FAF9F6] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-6 pt-6">
          <h2
            id="cash-tip-edit-title"
            className="font-serif text-2xl text-stone-900"
          >
            Change the tip?
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-stone-600">
            The service amount stays the same. Leave this blank, or enter $0, to clear the tip.
          </p>
          <label className="mt-4 block">
            <span className="text-[10px] font-medium uppercase tracking-[0.18em] text-stone-500">
              Tip amount
            </span>
            <input
              type="text"
              inputMode="decimal"
              value={tipDollars}
              onChange={(e) => setTipDollars(e.target.value)}
              disabled={busy}
              placeholder="0.00"
              className="mt-1.5 w-full rounded-xl border border-stone-200 bg-white px-3 py-2.5 text-sm text-stone-800 outline-none transition focus:border-stone-400"
            />
            {tipInvalid ? (
              <span className="mt-1.5 block text-xs text-rose-700">
                Enter a tip from $0 to $10,000.
              </span>
            ) : null}
          </label>
          {error ? (
            <p className="mt-3 text-sm text-rose-700" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        <div className="mt-6 flex items-center justify-end gap-2 border-t border-stone-200 bg-white px-6 py-4">
          <button
            type="button"
            onClick={onDismiss}
            disabled={busy}
            className="rounded-full px-4 py-2 text-xs font-medium uppercase tracking-[0.16em] text-stone-500 transition-colors hover:bg-stone-100 disabled:opacity-50"
          >
            Back
          </button>
          <button
            type="button"
            onClick={() => onConfirm(tipCents ?? 0)}
            disabled={busy || tipInvalid}
            className="inline-flex items-center gap-1.5 rounded-full bg-stone-900 px-4 py-2 text-xs font-medium uppercase tracking-[0.16em] text-white transition-colors hover:bg-stone-800 disabled:opacity-50"
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            Save tip
          </button>
        </div>
      </div>
    </div>
  );
}

function StatusActionConfirmDialog({
  kind,
  clientName,
  bookingHasEnded = false,
  canChargeNoShow,
  noShowFeeCents,
  busy,
  onDismiss,
  onConfirmNoShow,
  onConfirmCancel,
}: {
  kind: StatusConfirmKind;
  clientName: string;
  bookingHasEnded?: boolean;
  canChargeNoShow: boolean;
  noShowFeeCents: number;
  busy: boolean;
  onDismiss: () => void;
  onConfirmNoShow: (charge: boolean) => void;
  onConfirmCancel: (sendSms: boolean) => void;
}) {
  const feeLabel = formatCentsUsd(noShowFeeCents);
  const isNoShow = kind === 'no-show';
  const [sendSms, setSendSms] = useState(true);

  return (
    <div
      className="absolute inset-0 z-10 flex items-center justify-center bg-stone-900/50 p-4 backdrop-blur-[2px]"
      onClick={busy ? undefined : onDismiss}
      role="dialog"
      aria-modal="true"
      aria-labelledby="status-confirm-title"
    >
      <div
        className="w-full max-w-md overflow-hidden rounded-2xl border border-stone-200/80 bg-[#FAF9F6] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-6 pt-6">
          <div className="flex items-start gap-3.5">
          <span
              className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full ${
              isNoShow
                  ? 'bg-amber-100 text-amber-800'
                : 'bg-rose-100 text-rose-600'
            }`}
          >
            {isNoShow ? (
                <Flag className="h-5 w-5" strokeWidth={1.7} />
            ) : (
              <X className="h-5 w-5" strokeWidth={1.6} />
            )}
          </span>
            <div className="min-w-0 flex-1 pt-0.5">
            <p className="text-[10px] font-medium uppercase tracking-[0.28em] text-stone-500">
              {isNoShow ? 'No-show' : 'Cancel booking'}
            </p>
            <h3
              id="status-confirm-title"
                className="mt-1 font-serif text-2xl leading-tight text-stone-900"
            >
              {isNoShow
                ? 'Mark as no-show?'
                : 'Cancel this appointment?'}
            </h3>
            </div>
          </div>

              {isNoShow ? (
            <div className="mt-5 space-y-3">
              <p className="text-sm leading-relaxed text-stone-600">
                <span className="font-medium text-stone-900">{clientName}</span>{' '}
                did not arrive for this booking.
              </p>

              <ul className="space-y-2 rounded-xl border border-stone-200 bg-white px-3.5 py-3">
                <li className="flex gap-2.5 text-sm leading-snug text-stone-700">
                  <span
                    className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-stone-100 text-[11px] font-semibold text-stone-600"
                    aria-hidden
                  >
                    +1
                  </span>
                  <span>
                    Adds 1 to their lifetime no-show count
                    {canChargeNoShow ? ' (either choice)' : ''}.
                  </span>
                </li>
                <li className="flex gap-2.5 text-sm leading-snug text-stone-700">
                  <span
                    className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-amber-100 text-amber-800"
                    aria-hidden
                  >
                    <Flag className="h-3 w-3" strokeWidth={2.2} />
                  </span>
                  <span>
                    {canChargeNoShow ? (
                      <>
                        <span className="font-medium text-stone-900">
                          Flag &amp; mark
                  </span>{' '}
                        also puts an attention flag on their calendar and
                        profile. Charging the fee does not.
                </>
              ) : (
                <>
                        Puts an attention flag on their calendar and client
                        profile.
                </>
              )}
                  </span>
                </li>
              </ul>

              {!canChargeNoShow && (
                <p className="text-xs leading-relaxed text-stone-500">
                  No vaulted card or service price on file — a fee can&apos;t
                  be charged automatically for this booking.
              </p>
            )}

              {canChargeNoShow && (
                <p className="rounded-xl border border-stone-200 bg-white px-3.5 py-2.5 text-xs leading-relaxed text-stone-600">
                  Fee if charged:{' '}
                  <span className="font-medium text-stone-900">
                  {Math.round(NO_SHOW_PENALTY_FRACTION * 100)}% ({feeLabel})
                  </span>{' '}
                  on the card saved at checkout.
              </p>
            )}
          </div>
          ) : (
            <div className="mt-4 space-y-3">
              {bookingHasEnded ? (
                <p className="text-sm leading-relaxed text-stone-600">
                  This booking for{' '}
                  <span className="font-medium text-stone-900">
                    {clientName}
                  </span>{' '}
                  has already ended.
                </p>
              ) : (
                <p className="text-sm leading-relaxed text-stone-600">
                  This will cancel the booking for{' '}
                  <span className="font-medium text-stone-900">
                    {clientName}
                  </span>
                  .
                </p>
              )}

              <ul className="space-y-2 rounded-xl border border-stone-200 bg-white px-3.5 py-3">
                <li className="flex gap-2.5 text-sm leading-snug text-stone-700">
                  <span
                    className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-stone-100 text-[11px] font-semibold text-stone-600"
                    aria-hidden
                  >
                    1
                  </span>
                  <span>It comes off your dashboard.</span>
                </li>
                <li className="flex gap-2.5 text-sm leading-snug text-stone-700">
                  <span
                    className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-stone-100 text-[11px] font-semibold text-stone-600"
                    aria-hidden
                  >
                    2
                  </span>
                  <span>
                    {bookingHasEnded ? (
                      <>
                        Cal.com keeps it as a completed visit. They
                        don&apos;t allow cancelling a booking that has
                        already ended.
                      </>
                    ) : (
                      <>
                        Cal.com cancels the booking, including their
                        cancellation email to the client.
                      </>
                    )}
                  </span>
                </li>
                <li className="flex gap-2.5 text-sm leading-snug text-stone-700">
                  <span
                    className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-stone-100 text-[11px] font-semibold text-stone-600"
                    aria-hidden
                  >
                    3
                  </span>
                  <span>
                    A studio text still goes out unless you uncheck
                    below.
                  </span>
                </li>
              </ul>

              {bookingHasEnded ? (
                <p className="text-xs leading-relaxed text-stone-500">
                  If they didn&apos;t come, go back and use No-show
                  instead.
                </p>
              ) : null}
            </div>
          )}
          {!isNoShow && (
            <AdminSendSmsCheckbox
              className="mt-4"
              checked={sendSms}
              onChange={setSendSms}
              disabled={busy}
            />
          )}
        </div>

        <div className="mt-6 flex flex-col-reverse gap-2 border-t border-stone-200/70 bg-white/70 px-5 py-4 sm:flex-row sm:items-center sm:justify-end">
          <button
            type="button"
            onClick={onDismiss}
            disabled={busy}
            className="rounded-full border border-stone-200 bg-white px-4 py-2.5 text-xs font-medium uppercase tracking-[0.16em] text-stone-600 transition-colors hover:bg-stone-50 disabled:opacity-50"
          >
            Go back
          </button>

          {isNoShow ? (
            canChargeNoShow ? (
            <>
              <button
                type="button"
                onClick={() => onConfirmNoShow(false)}
                disabled={busy}
                  className="inline-flex items-center justify-center gap-1.5 rounded-full border border-amber-300 bg-amber-50 px-4 py-2.5 text-xs font-medium uppercase tracking-[0.14em] text-amber-950 transition-colors hover:bg-amber-100 disabled:opacity-50"
              >
                {busy ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                    <Flag className="h-3 w-3" strokeWidth={2.2} />
                )}
                  {busy ? 'Saving' : 'Flag & mark'}
              </button>
              <button
                type="button"
                onClick={() => onConfirmNoShow(true)}
                  disabled={busy}
                  className="rounded-full border border-amber-800 bg-amber-800 px-4 py-2.5 text-xs font-medium uppercase tracking-[0.14em] text-white transition-colors hover:bg-amber-900 disabled:opacity-50"
              >
                {busy ? (
                  <span className="inline-flex items-center gap-1.5">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    Charging
                  </span>
                ) : (
                  `Charge ${feeLabel}`
                )}
              </button>
            </>
          ) : (
            <button
              type="button"
                onClick={() => onConfirmNoShow(false)}
                disabled={busy}
                className="inline-flex items-center justify-center gap-1.5 rounded-full border border-amber-800 bg-amber-800 px-4 py-2.5 text-xs font-medium uppercase tracking-[0.14em] text-white transition-colors hover:bg-amber-900 disabled:opacity-50"
              >
                {busy ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Flag className="h-3 w-3" strokeWidth={2.2} />
                )}
                {busy ? 'Saving' : 'Flag & mark no-show'}
              </button>
            )
          ) : (
            <button
              type="button"
              onClick={() => onConfirmCancel(sendSms)}
              disabled={busy}
              className="rounded-full border border-rose-600 bg-rose-600 px-4 py-2.5 text-xs font-medium uppercase tracking-[0.16em] text-white transition-colors hover:bg-rose-700 disabled:opacity-50"
            >
              {busy ? (
                <span className="inline-flex items-center gap-1.5">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  Canceling
                </span>
              ) : (
                'Confirm cancel'
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function CalCancelNoticeDialog({
  message,
  onAcknowledge,
}: {
  message: string;
  onAcknowledge: () => void;
}) {
  return (
    <div
      className="absolute inset-0 z-10 flex items-center justify-center bg-stone-900/50 p-4 backdrop-blur-[2px]"
      onClick={onAcknowledge}
      role="dialog"
      aria-modal="true"
      aria-labelledby="cal-cancel-notice-title"
    >
      <div
        className="w-full max-w-md overflow-hidden rounded-2xl border border-stone-200/80 bg-[#FAF9F6] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-6 pt-6">
          <div className="flex items-start gap-3.5">
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-amber-100 text-amber-800">
              <AlertCircle className="h-5 w-5" strokeWidth={1.7} />
            </span>
            <div className="min-w-0 flex-1 pt-0.5">
              <p className="text-[10px] font-medium uppercase tracking-[0.28em] text-stone-500">
                Saved on your dashboard
              </p>
              <h3
                id="cal-cancel-notice-title"
                className="mt-1 font-serif text-2xl leading-tight text-stone-900"
              >
                Cal.com didn&apos;t confirm
              </h3>
            </div>
          </div>
          <p className="mt-4 text-sm leading-relaxed text-stone-600">
            The appointment is gone from your calendar. Cal.com did not
            cancel it:{' '}
            <span className="font-medium text-stone-900">{message}</span>
          </p>
          <p className="mt-3 text-xs leading-relaxed text-stone-500">
            You may want to check the booking in Cal.com.
          </p>
        </div>
        <div className="mt-6 flex justify-end border-t border-stone-200/70 bg-white/70 px-5 py-4">
          <button
            type="button"
            onClick={onAcknowledge}
            className="rounded-full border border-stone-900 bg-stone-900 px-4 py-2.5 text-xs font-medium uppercase tracking-[0.16em] text-stone-50 transition-colors hover:bg-stone-800"
          >
            OK
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── HELPERS ───────────────────────────────────────────────────────────────

/**
 * Format a numeric price the same way the public homepage does — a
 * bare integer for whole-dollar amounts, two decimal places when the
 * studio enters cents. Keeps the modal feeling like an extension of
 * the customer-facing menu rather than its own visual dialect.
 */
function formatPrice(price: number): string {
  if (Number.isInteger(price)) return String(price);
  return price.toFixed(2);
}

function formatCentsUsd(cents: number): string {
  if (!Number.isFinite(cents) || cents <= 0) return '$0';
  const dollars = cents / 100;
  return dollars % 1 === 0
    ? `$${dollars.toFixed(0)}`
    : `$${dollars.toFixed(2)}`;
}

