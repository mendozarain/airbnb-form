import {
  CalendarX2,
  Inbox,
  MessageCircle,
  Plus,
  RefreshCw,
  Search,
  SearchX,
  TriangleAlert,
  UserRound
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { PURPOSES, type BookingSummary, type InviteSummary, type Purpose, type SettingsStatus } from "@cozy-d-714/shared";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogTrigger
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { LoadError, LoadingCard, LoadingChip } from "@/components/ui/loading";
import { Row } from "@/components/ui/row";
import { Select } from "@/components/ui/select";
import { PageHeader } from "@/components/page-header";
import { api } from "@/lib/api";
import { useLoadingMessage } from "@/lib/use-loading";
import { channelLabel, formatDate, registrationTone, statusLabel } from "@/lib/display";

const filters = [
  "all",
  "needs_registration",
  "pending",
  "review",
  "done",
  "rejected",
  "uncategorized"
] as const;

export function RegistrationsPage() {
  const [bookings, setBookings] = useState<BookingSummary[]>([]);
  const [uncategorized, setUncategorized] = useState<InviteSummary[]>([]);
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [filter, setFilter] = useState<(typeof filters)[number]>("all");
  const [syncing, setSyncing] = useState(false);
  const [googleRecovery, setGoogleRecovery] = useState<SettingsStatus["googleRecovery"] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const settingsLoaded = useRef(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(query), 300);
    return () => window.clearTimeout(timer);
  }, [query]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [bookingResult, inviteResult, settings] = await Promise.all([
        api.listBookings({ query: debounced }),
        api.listUncategorizedRegistrations(),
        settingsLoaded.current ? Promise.resolve(null) : api.getSettings()
      ]);
      setBookings(bookingResult.bookings);
      setUncategorized(inviteResult.registrations.map((registration) => registration.invite));
      if (settings) {
        setGoogleRecovery(settings.googleRecovery);
        settingsLoaded.current = true;
      }
      setLoaded(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not load registrations");
    } finally {
      setLoading(false);
    }
  }, [debounced]);
  useEffect(() => void load(), [load]);

  const counts = useMemo(() => {
    const result: Record<string, number> = { all: bookings.length, uncategorized: uncategorized.length };
    for (const booking of bookings)
      result[booking.registrationStatus] = (result[booking.registrationStatus] ?? 0) + 1;
    return result;
  }, [bookings, uncategorized]);
  const shown = useMemo(
    () =>
      filter === "all" || filter === "uncategorized"
        ? bookings
        : bookings.filter((booking) => booking.registrationStatus === filter),
    [bookings, filter]
  );
  const refreshLabel = useLoadingMessage("Refreshing…", loading && loaded);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Registrations"
        description="Every guest link and submission, organized under its booking."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              loading={syncing}
              loadingText="Syncing…"
              onClick={async () => {
                setSyncing(true);
                try {
                  const result = await api.syncBookings();
                  toast.success(`Synced ${result.found ?? 0} Hostex reservation(s); no messages were sent`);
                  await load();
                } catch (reason) {
                  toast.error(reason instanceof Error ? reason.message : "Sync failed");
                } finally {
                  setSyncing(false);
                }
              }}
            >
              <MessageCircle className="size-4" />
              Sync Hostex
            </Button>
            <AddDirectBookingDialog />
          </div>
        }
      />

      {googleRecovery && googleRecovery.state !== "idle" && (
        <Row
          icon={TriangleAlert}
          iconTone="orange"
          title={
            googleRecovery.state === "recovering"
              ? "Reconnecting Google"
              : "Waiting for manual Google session"
          }
          meta="Queued registrations are held safely and resume oldest-first once the PMO form session is verified."
        />
      )}

      {error && !loaded ? (
        <LoadError message={error} onRetry={() => void load()} />
      ) : !loaded ? (
        <LoadingCard label="Loading registrations…" rows={5} />
      ) : (
        <Card className="relative overflow-hidden">
          {loading && <div className="sg-loadbar" aria-hidden="true" />}
          <CardHeader className="flex-col gap-4 sm:flex-row sm:items-center">
            <div className="relative w-full flex-1">
              <Search
                className="absolute left-4 top-1/2 size-4 -translate-y-1/2 text-ink-muted"
                aria-hidden="true"
              />
              <Input
                className="pl-11"
                aria-label="Search registrations"
                placeholder="Search guest, email, or reservation…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
            {loading ? (
              <LoadingChip label={refreshLabel} />
            ) : (
              <Button size="icon" variant="secondary" aria-label="Refresh" onClick={() => void load()}>
                <RefreshCw className="size-4" />
              </Button>
            )}
          </CardHeader>
          <div className="flex gap-2 overflow-x-auto px-5 pb-4 sm:px-6">
            {filters.map((value) => (
              <button
                key={value}
                onClick={() => setFilter(value)}
                aria-pressed={filter === value}
                className={`h-10 shrink-0 whitespace-nowrap rounded-full px-4 text-sm font-medium transition-colors ${filter === value ? "bg-primary text-on-primary" : "bg-surface-sunken text-ink-muted hover:text-ink"}`}
              >
                {statusLabel(value)}
                {counts[value] ? <span className="ml-1.5 text-mono opacity-70">{counts[value]}</span> : null}
              </button>
            ))}
          </div>
          <CardBody>
            {filter === "uncategorized" ? (
              <Uncategorized invites={uncategorized} bookings={bookings} onAssigned={load} />
            ) : (
              <div className="grid gap-3">
                {shown.map((booking, index) => (
                  <Row
                    key={booking.id}
                    index={index}
                    to={`/admin/bookings/${booking.id}`}
                    icon={UserRound}
                    title={booking.guestName || "Guest name unavailable"}
                    meta={
                      <>
                        {channelLabel(booking.channelType)} ·{" "}
                        <span className="text-mono">{booking.reservationCode}</span>
                        <br />
                        {formatDate(booking.checkIn)} – {formatDate(booking.checkOut)}
                      </>
                    }
                    trailing={
                      <Badge
                        tone={registrationTone(booking.registrationStatus)}
                        dot
                        live={booking.registrationStatus === "pending"}
                      >
                        {statusLabel(booking.registrationStatus)}
                      </Badge>
                    }
                  />
                ))}
                {shown.length === 0 && (
                  <EmptyState
                    icon={query ? SearchX : CalendarX2}
                    title={query ? `No matches for "${query}"` : "Nothing in this view"}
                    description={
                      query
                        ? "Try a different word or clear your filters."
                        : "Try a different filter to see more bookings."
                    }
                    action={
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          setFilter("all");
                          setQuery("");
                        }}
                      >
                        Clear filters
                      </Button>
                    }
                  />
                )}
              </div>
            )}
          </CardBody>
        </Card>
      )}
    </div>
  );
}

function manilaDateOffset(days: number) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date(Date.now() + days * 86_400_000));
  const map = Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

function clampGuests(value: number) {
  return Math.min(10, Math.max(1, Math.trunc(value) || 1));
}

function AddDirectBookingDialog() {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [guestName, setGuestName] = useState("");
  const [checkIn, setCheckIn] = useState(() => manilaDateOffset(0));
  const [checkOut, setCheckOut] = useState(() => manilaDateOffset(1));
  const [numberOfGuests, setNumberOfGuests] = useState(1);
  const [purpose, setPurpose] = useState<Purpose>("Tenant");
  const [guestEmail, setGuestEmail] = useState("");
  const [guestPhone, setGuestPhone] = useState("");
  const [remarks, setRemarks] = useState("");
  const [creating, setCreating] = useState(false);

  const resetForm = () => {
    setGuestName("");
    setCheckIn(manilaDateOffset(0));
    setCheckOut(manilaDateOffset(1));
    setNumberOfGuests(1);
    setPurpose("Tenant");
    setGuestEmail("");
    setGuestPhone("");
    setRemarks("");
  };

  const datesValid = Boolean(checkIn && checkOut && checkOut >= checkIn);

  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (nextOpen) resetForm();
      }}
    >
      <AlertDialogTrigger asChild>
        <Button>
          <Plus className="size-4" />
          Add registration
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            if (!datesValid) return;
            setCreating(true);
            try {
              const result = await api.createManualBooking({
                guestName: guestName.trim() || undefined,
                guestEmail: guestEmail.trim() || undefined,
                guestPhone: guestPhone.trim() || undefined,
                checkIn,
                checkOut,
                numberOfGuests: clampGuests(numberOfGuests),
                purpose,
                remarks: remarks.trim() || undefined
              });
              let copied = false;
              try {
                await navigator.clipboard.writeText(result.guestUrl);
                copied = true;
              } catch {
                // Clipboard may be unavailable outside secure gesture contexts.
              }
              toast.success(
                copied ? "Direct registration created and link copied" : "Direct registration created"
              );
              setOpen(false);
              navigate(`/admin/bookings/${result.booking.id}`);
            } catch (reason) {
              toast.error(reason instanceof Error ? reason.message : "Could not create registration");
            } finally {
              setCreating(false);
            }
          }}
        >
          <AlertDialogTitle>Add direct registration</AlertDialogTitle>
          <AlertDialogDescription>
            For guests who booked directly outside Airbnb, Agoda, or Booking.com. Creates the booking and
            an active registration link without sending anything automatically.
          </AlertDialogDescription>

          <div className="mt-4 space-y-4">
            <div className="space-y-2">
              <Label htmlFor="manual-guest-name">Guest name</Label>
              <Input
                id="manual-guest-name"
                placeholder="e.g. Maria Santos (optional)"
                value={guestName}
                onChange={(event) => setGuestName(event.target.value)}
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="manual-check-in">Check-in</Label>
                <Input
                  id="manual-check-in"
                  type="date"
                  required
                  value={checkIn}
                  onChange={(event) => {
                    const next = event.target.value;
                    setCheckIn(next);
                    if (next && checkOut && next > checkOut) setCheckOut(next);
                  }}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="manual-check-out">Check-out</Label>
                <Input
                  id="manual-check-out"
                  type="date"
                  required
                  min={checkIn}
                  value={checkOut}
                  onChange={(event) => setCheckOut(event.target.value)}
                />
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="manual-guests">Number of guests</Label>
                <Input
                  id="manual-guests"
                  type="number"
                  min={1}
                  max={10}
                  required
                  value={numberOfGuests}
                  onChange={(event) => setNumberOfGuests(clampGuests(Number(event.target.value)))}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="manual-purpose">Purpose</Label>
                <Select
                  id="manual-purpose"
                  value={purpose}
                  onChange={(event) => setPurpose(event.target.value as Purpose)}
                >
                  {PURPOSES.map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </Select>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="manual-guest-email">Guest email (optional)</Label>
                <Input
                  id="manual-guest-email"
                  type="email"
                  placeholder="guest@example.com"
                  value={guestEmail}
                  onChange={(event) => setGuestEmail(event.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="manual-guest-phone">Guest phone (optional)</Label>
                <Input
                  id="manual-guest-phone"
                  type="tel"
                  placeholder="+63 917 123 4567"
                  value={guestPhone}
                  onChange={(event) => setGuestPhone(event.target.value)}
                />
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="manual-remarks">Notes (optional)</Label>
              <Input
                id="manual-remarks"
                placeholder="e.g. Direct booking via Messenger"
                value={remarks}
                onChange={(event) => setRemarks(event.target.value)}
              />
            </div>
          </div>

          <AlertDialogFooter>
            <AlertDialogCancel type="button" disabled={creating}>
              Cancel
            </AlertDialogCancel>
            <Button type="submit" disabled={!datesValid} loading={creating} loadingText="Creating…">
              <Plus className="size-4" />
              Create registration
            </Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function Uncategorized({
  invites,
  bookings,
  onAssigned
}: {
  invites: InviteSummary[];
  bookings: BookingSummary[];
  onAssigned: () => Promise<void>;
}) {
  return (
    <div>
      <CardTitle className="text-heading-s">Uncategorized legacy links</CardTitle>
      <CardDescription className="mb-4">
        Records without one exact Hostex guest-and-date match remain here.
      </CardDescription>
      <div className="grid gap-3">
        {invites.map((invite) => (
          <UncategorizedRow key={invite.id} invite={invite} bookings={bookings} onAssigned={onAssigned} />
        ))}
        {invites.length === 0 && (
          <EmptyState
            icon={Inbox}
            tone="done"
            title="You're all caught up"
            description="Every guest link is matched to a booking."
          />
        )}
      </div>
    </div>
  );
}

function UncategorizedRow({
  invite,
  bookings,
  onAssigned
}: {
  invite: InviteSummary;
  bookings: BookingSummary[];
  onAssigned: () => Promise<void>;
}) {
  const candidates = bookings.filter(
    (booking) => booking.checkIn === invite.checkIn && booking.checkOut === invite.checkOut
  );
  const [bookingId, setBookingId] = useState(candidates[0]?.id ?? "");
  const [assigning, setAssigning] = useState(false);
  return (
    <div className="sg-row flex flex-col gap-3 rounded-lg bg-surface-sunken p-4 sm:p-5 lg:flex-row lg:items-center">
      <div className="min-w-0 flex-1">
        <p className="text-title text-ink">{invite.purpose}</p>
        <p className="text-sm text-ink-muted">
          {formatDate(invite.checkIn)} – {formatDate(invite.checkOut)}
        </p>
      </div>
      <Badge>{statusLabel(invite.status)}</Badge>
      {candidates.length > 0 && (
        <div className="flex gap-2">
          <Select
            className="h-10 max-w-64 text-sm"
            aria-label="Booking"
            value={bookingId}
            onChange={(event) => setBookingId(event.target.value)}
          >
            {candidates.map((booking) => (
              <option key={booking.id} value={booking.id}>
                {booking.guestName || booking.reservationCode}
              </option>
            ))}
          </Select>
          <Button
            size="sm"
            loading={assigning}
            loadingText="Assigning…"
            onClick={async () => {
              setAssigning(true);
              try {
                await api.assignInviteBooking(invite.id, bookingId);
                toast.success("Registration assigned to booking");
                await onAssigned();
              } catch (reason) {
                toast.error(reason instanceof Error ? reason.message : "Could not assign");
              } finally {
                setAssigning(false);
              }
            }}
          >
            Assign
          </Button>
        </div>
      )}
    </div>
  );
}
