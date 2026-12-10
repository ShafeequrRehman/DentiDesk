import { cs, setClinicMoney } from '@/lib/currency';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { ShoppingCart, Plus, X, CheckCircle2, AlertCircle, MapPin, Download, UtensilsCrossed, Share, RotateCcw, Edit3, Clock, Check, Bike, Phone, Heart, Quote, Star } from 'lucide-react';
import { getProductImageUrl } from '@/lib/asset-path';
import { placeholderImage } from '@/lib/food-images';
import {
  createPublicOrder,
  fetchPublicBookedSlots,
  fetchPublicCustomerStatus,
  fetchPublicMenu,
  fetchPublicOrderStatus,
  initiatePublicPayment,
  requestOrderChange,
  type PaymentRedirect,
  type PublicMenuProduct,
  type PublicMenuResponse,
  type PublicOrderResult,
  type PublicOrderStatus,
  type PublicChangeRequest,
} from '@/lib/public-order-api';
import { getApiBaseCandidates } from '@/lib/api';
import TestimonialMedia from '@/components/TestimonialMedia';
import RefreshAppButton from '@/components/RefreshAppButton';
import { fetchPublicTestimonials, type PublicTestimonial } from '@/lib/public-order-api';
import { clinicEnd, clinicStart, dayOpen, describeSchedule, drsForService, inToday, sortByShowOrder, formatAppointmentDate, formatSlot, isDoctorProduct, isSlotInPast, NO_EXTRA, scheduleOf, setClinicHours, slotOpen, todayISO, useTimeSlots, type ExtraDay, WEEKDAY_LONG, WEEKDAY_SHORT, weekdayOfISO } from '@/lib/appointments';

// A plain numbered table ("5") still needs the "Table " prefix to read as
// a table at all - a custom label already reads fine on its own. Only ever
// used for a pre-existing Dine-In order's historical table display below
// (Dining Tables/table selection has been removed from the ordering flow
// itself).
function formatTableLabel(table: string): string {
  return /^\d+$/.test(table) ? `Table ${table}` : table;
}

// The customer-facing QR ordering PWA (see Settings > Customer Ordering for
// how a shop gets its link/QR) - reachable at /order/:shopId with NO login,
// from a customer's own phone browser after scanning the shop's QR code,
// and installable to their home screen (see manifest.json/sw.js - this is
// deliberately a plain installable web app, not an Expo/APK build, per an
// explicit request to avoid app-store/build-pipeline overhead). A second
// route, /order/:shopId/status/:orderId, deep-links straight to the
// tracking view below - used when a JazzCash/EasyPaisa payment redirects
// the customer's browser back (see publicOrderController.js's
// jazzCashCallback/easyPaisaCallback) and by anyone re-opening/bookmarking
// their order.
//
// Every write here goes through backend/controllers/publicOrderController.js,
// which re-validates and re-prices everything server-side. This page's job
// is just to collect the order and show a clear error if the backend
// rejects it, not to be the source of truth for any of those checks itself.

type CartLine = { product: PublicMenuProduct; quantity: number };
// Dine-In/table selection has been removed from customer ordering - a
// customer can only place a Takeaway or Delivery order now.
type OrderType = 'TakeAway' | 'Delivery';

const formatter = new Intl.NumberFormat('en-PK', { maximumFractionDigits: 0 });

// Mirrors POSPage.tsx's own ProductGroup exactly, so the customer page
// browses the catalog the same way desktop does: every Product record
// that shares the same category+name (Category "Pizza" -> item "Special
// Pizza") is one product document PER size/variation (see
// ProductManagementSection.tsx's "Add multiple variations" flow) - the
// menu groups them back into one tile, and only opens a size/variation
// picker when there's more than one to choose from. A flat one-card-per-
// variation grid (the old behavior here) meant "Special Pizza" showed up
// as three separate, identically-named cards (Small/Medium/Large) instead
// of one "Special Pizza -> choose a size" tile like desktop.
type ProductGroup = {
  key: string;
  name: string;
  category: string;
  image: string;
  color: string;
  description: string;
  isDeal: boolean;
  variations: PublicMenuProduct[];
  // Has real options (not just "Standard") - always opens the option picker.
  hasOptions?: boolean;
};

function groupMenuProducts(products: PublicMenuProduct[]): ProductGroup[] {
  const map = new Map<string, ProductGroup>();
  for (const product of products) {
    const key = product.isDeal ? `deal:${product.id}` : `${product.category}::${product.name}`;
    const existing = map.get(key);
    if (existing) {
      existing.variations.push(product);
    } else {
      map.set(key, {
        key,
        name: product.name,
        category: product.category,
        image: product.image,
        color: product.color,
        description: product.description,
        isDeal: Boolean(product.isDeal),
        variations: [product],
      });
    }
  }
  // A service with real options: the plain "Standard" entry is not offered.
  return sortByShowOrder(Array.from(map.values()).map((group) => {
    const options = group.variations.filter((v) => v.variation && v.variation !== 'Standard');
    return options.length && !group.isDeal ? { ...group, image: group.image || options.find((v) => v.image)?.image || '', variations: options, hasOptions: true } : group;
  }));
}

// One entry per shop, holding whatever order this device currently
// considers "the one I'm tracking" - see the persistence effect in
// CustomerOrderPage below. Scoped per shopId (not global) since a
// customer's phone could plausibly have an active order at more than one
// shop at once, even though only one PER SHOP is allowed (see
// publicOrderController.js's createOrder).
function activeOrderStorageKey(shopId: string) {
  return `posCustomerActiveOrder:${shopId}`;
}
function readSavedOrderId(shopId: string): string | null {
  try {
    return localStorage.getItem(activeOrderStorageKey(shopId));
  } catch {
    return null;
  }
}
function saveActiveOrderId(shopId: string, orderId: string) {
  try {
    localStorage.setItem(activeOrderStorageKey(shopId), orderId);
  } catch {
    // Best-effort only - private browsing / storage-disabled just means
    // the customer has to re-find their order via the shop's own tracking
    // link (e.g. a payment-gateway redirect) instead of it surviving a
    // closed tab. Never blocks ordering itself.
  }
}
function clearSavedOrderId(shopId: string) {
  try {
    localStorage.removeItem(activeOrderStorageKey(shopId));
  } catch {
    // See saveActiveOrderId.
  }
}

const TRACKING_LABELS: Record<string, { label: string; tone: string }> = {
  awaiting_confirmation: { label: 'Waiting for the clinic to accept your appointment', tone: 'bg-amber-50 text-amber-800' },
  confirmed: { label: 'Your appointment is confirmed', tone: 'bg-blue-50 text-blue-800' },
  // Older appointments may still carry these - they read as confirmed.
  preparing: { label: 'Your appointment is confirmed', tone: 'bg-blue-50 text-blue-800' },
  ready: { label: 'Your appointment is confirmed', tone: 'bg-blue-50 text-blue-800' },
  cancelled: { label: 'This appointment was cancelled', tone: 'bg-rose-50 text-rose-800' },
};

type LocationResult =
  | { ok: true; lat: number; lng: number; accuracy?: number }
  | { ok: false; reason: 'unsupported' | 'denied' | 'unavailable' | 'timeout' };

// Real-time location capture for a Delivery order - MANDATORY, not
// best-effort (see publicOrderController.js's createOrder, which now
// rejects a Delivery order with no valid lat/lng at all - a customer typing
// an address alone is no longer enough on its own). Returns a specific
// failure reason rather than just null, so handlePlaceOrder can show the
// customer an actionable message (e.g. "you denied location access" is a
// very different fix than "your GPS timed out").
function captureLocation(): Promise<LocationResult> {
  return new Promise((resolve) => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      return resolve({ ok: false, reason: 'unsupported' });
    }
    navigator.geolocation.getCurrentPosition(
      (position) => resolve({ ok: true, lat: position.coords.latitude, lng: position.coords.longitude, accuracy: position.coords.accuracy }),
      (error) => {
        // GeolocationPositionError codes: 1 = PERMISSION_DENIED, 2 =
        // POSITION_UNAVAILABLE, 3 = TIMEOUT.
        if (error.code === 1) resolve({ ok: false, reason: 'denied' });
        else if (error.code === 3) resolve({ ok: false, reason: 'timeout' });
        else resolve({ ok: false, reason: 'unavailable' });
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 },
    );
  });
}

type LocationErrorReason = Extract<LocationResult, { ok: false }>['reason'];

const LOCATION_ERROR_MESSAGE: Record<LocationErrorReason, string> = {
  unsupported: "Your browser doesn't support location - please try a different browser (Chrome works best) to place a delivery appointment.",
  denied: 'You denied location access. Please allow location for this site in your browser settings, then try again - delivery appointments require it so the rider can find you.',
  unavailable: "Couldn't get your location - please check your GPS/network connection and try again.",
  timeout: 'Getting your location took too long - please make sure GPS is on and try again.',
};

// Mirrors publicOrderController.js's own ADD_ITEMS_WINDOW_MS - kept in
// sync with the server-side cutoff so the countdown shown here never
// promises more time than the backend will actually honor (the backend
// re-checks this regardless, so this is purely a UX courtesy).
const ADD_ITEMS_WINDOW_MS = 5 * 60 * 1000;

function useCountdown(deadline: number): number {
  const [remaining, setRemaining] = useState(() => Math.max(deadline - Date.now(), 0));
  useEffect(() => {
    setRemaining(Math.max(deadline - Date.now(), 0));
    const intervalId = window.setInterval(() => setRemaining(Math.max(deadline - Date.now(), 0)), 1000);
    return () => window.clearInterval(intervalId);
  }, [deadline]);
  return remaining;
}

function formatCountdown(ms: number): string {
  const totalSeconds = Math.max(Math.ceil(ms / 1000), 0);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

// Auto-submits a hidden HTML form to the gateway's own hosted checkout
// page - JazzCash/EasyPaisa both expect a real browser POST (not a fetch/
// XHR redirect) so their page can render normally and eventually redirect
// back through publicOrderController.js's callback routes.
function redirectToGateway(redirect: PaymentRedirect) {
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = redirect.url;
  Object.entries(redirect.fields).forEach(([key, value]) => {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = key;
    input.value = value;
    form.appendChild(input);
  });
  document.body.appendChild(form);
  form.submit();
}

// Same "choose a size/variation" bottom sheet as desktop's
// Which days and hours a Dr/Service can be booked (set in Manage
// Appointments) - shown on the card so patients know before they book.
function ScheduleInfo({ product, compact }: { product: PublicMenuProduct; compact?: boolean }) {
  const schedule = scheduleOf(product);
  const everyDay = schedule.days.length === 0 || schedule.days.length === 7;
  const hours = `${formatSlot(schedule.start || clinicStart())} - ${formatSlot(schedule.end || clinicEnd())}`;
  return (
    <div className={compact ? 'mt-1' : 'mt-1.5 space-y-1'}>
      <div className="flex flex-wrap gap-0.5" title={everyDay ? 'Available every day' : `Available: ${schedule.days.map((d) => WEEKDAY_LONG[d]).join(', ')}`}>
        {WEEKDAY_SHORT.map((label, day) => {
          const on = everyDay || schedule.days.includes(day);
          return (
            <span
              key={label}
              className={`rounded-md px-1 py-0.5 text-[9px] font-black leading-none ${on ? 'bg-[#00B0C7] text-white' : 'bg-gray-100 text-gray-300 line-through'}`}
            >
              {label.slice(0, 2)}
            </span>
          );
        })}
      </div>
      <p className="mt-1 flex items-center gap-1 text-[10px] font-bold text-gray-500">
        <Clock size={11} className="shrink-0 text-[#007F90]" />
        <span className="truncate">{everyDay ? 'Every day' : schedule.days.map((d) => WEEKDAY_SHORT[d]).join(', ')} · {hours}</span>
      </p>
    </div>
  );
}

// VariationPickerModal (POSPage.tsx) - a single tap adds ONE of that
// variation straight to the cart and closes the sheet, matching desktop's
// own tap-to-add behavior exactly (no separate quantity stepper inside
// here; further quantity changes happen back on the card/cart list, same
// as everywhere else on this page).
function VariationPickerSheet({ group, inCart, onApply, onClose }: { group: ProductGroup; inCart: (variation: PublicMenuProduct) => boolean; onApply: (selected: PublicMenuProduct[]) => void; onClose: () => void }) {
  // Options of a service (e.g. which tooth) - tick one or several; each
  // ticked option is its own line on the appointment, with its own price.
  const [picked, setPicked] = useState<Set<string>>(() => new Set(group.variations.filter(inCart).map((v) => v.id)));
  const chosen = group.variations.filter((v) => picked.has(v.id));
  const anyHidden = chosen.some((v) => v.priceHidden);
  const sum = chosen.reduce((n, v) => n + Number(v.price || 0), 0);
  function toggle(id: string) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  return (
    <div className="fixed inset-0 z-40 flex items-end bg-slate-900/50 backdrop-blur-sm sm:items-center sm:justify-center" onClick={onClose}>
      {/* Solid white - the page behind must not show through */}
      <div className="w-full max-w-sm rounded-t-[28px] bg-white p-6 shadow-2xl sm:rounded-[28px]" onClick={(event) => event.stopPropagation()}>
        <div className="mb-4 flex items-center gap-3">
          <div className={`h-14 w-14 shrink-0 overflow-hidden rounded-[16px] shadow-inner ${group.color || 'bg-indigo-50'} p-2`}>
            <img src={getProductImageUrl(group.variations.find((v) => v.image)?.image || group.image) || placeholderImage(group)} alt={group.name} className="h-full w-full object-contain" />
          </div>
          <div className="min-w-0">
            <h3 className="truncate text-lg font-black text-gray-900">{group.name}</h3>
            <p className="text-xs font-bold text-gray-400">Tick one or more options</p>
          </div>
        </div>
        <div className="max-h-[340px] space-y-2 overflow-y-auto">
          {group.variations.map((variation) => {
            const on = picked.has(variation.id);
            const img = getProductImageUrl(variation.image);
            return (
              <button
                key={variation.id}
                type="button"
                onClick={() => toggle(variation.id)}
                className={`flex w-full items-center gap-3 rounded-2xl border px-3 py-2.5 text-left shadow-inner transition ${on ? 'border-[#00B0C7] bg-[#EBFAFC]' : 'border-gray-200 bg-white hover:border-[#00B0C7]/70'}`}
              >
                <span className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md border-2 ${on ? 'border-[#009AAE] bg-[#14BCD1] text-white' : 'border-gray-300 bg-white'}`}>
                  {on ? <Check size={13} strokeWidth={3} /> : null}
                </span>
                {img ? <img src={img} alt="" className="h-12 w-12 shrink-0 rounded-lg object-cover ring-1 ring-gray-200" /> : null}
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-black text-gray-900">{variation.variation || 'Standard'}</p>
                  <ScheduleInfo product={variation} compact />
                </div>
                {variation.priceHidden ? null : <span className="shrink-0 text-sm font-black text-gray-900">{cs()}{formatter.format(variation.price)}</span>}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          onClick={() => onApply(chosen)}
          className="mt-4 w-full rounded-2xl border-[0.5px] border-white/50 bg-gradient-to-b from-[#A8E9F1] to-[#14BCD1] py-3 text-sm font-black text-black shadow-[inset_0_1px_0_rgba(255,255,255,0.6),inset_0_-2px_6px_rgba(0,110,125,0.4)] transition hover:brightness-105"
        >
          {chosen.length === 0 ? 'Done (none selected)' : `Add ${chosen.length} option${chosen.length === 1 ? '' : 's'}${anyHidden ? '' : ` · ${cs()}${formatter.format(sum)}`}`}
        </button>
        <button type="button" onClick={onClose} className="glass-pill mt-2 w-full rounded-2xl py-3 text-sm font-black text-gray-600 transition hover:bg-white/70">
          Cancel
        </button>
      </div>
    </div>
  );
}

// Lets the customer ask to add and/or remove items on an order they
// already placed - never applied directly (see publicOrderController.js's
// requestOrderChange): it just sits on the order as a pending request
// until staff approves or rejects it from the Sales dashboard (see
// SalesPage.tsx's OnlineOrderControls). Adding new items is only offered
// within ADD_ITEMS_WINDOW_MS of the order being placed (the kitchen may
// already be well underway after that) - removals stay available for as
// long as the order itself is still open to changes at all (see
// OrderStatusPanel's own canRequestChange).
function ChangeRequestModal({
  shopId,
  status,
  onClose,
  onSubmitted,
}: {
  shopId: string;
  status: PublicOrderStatus;
  onClose: () => void;
  onSubmitted: (request: PublicChangeRequest) => void;
}) {
  const deadline = useMemo(() => new Date(status.createdAt).getTime() + ADD_ITEMS_WINDOW_MS, [status.createdAt]);
  const remaining = useCountdown(deadline);
  const canAdd = remaining > 0;

  const [menu, setMenu] = useState<PublicMenuResponse | null>(null);
  const [menuLoading, setMenuLoading] = useState(canAdd);
  const [addQuantities, setAddQuantities] = useState<Map<string, number>>(new Map());
  const [removeQuantities, setRemoveQuantities] = useState<Map<string, number>>(new Map());
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!canAdd) {
      setMenuLoading(false);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const result = await fetchPublicMenu(shopId);
        if (!cancelled) setMenu(result);
      } catch {
        // Best-effort - the Add section just stays empty if this fails;
        // removals (loaded straight from `status`, no fetch needed) still work.
      } finally {
        if (!cancelled) setMenuLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [shopId, canAdd]);

  function itemKey(name: string, variation: string) {
    return `${name}::${variation}`;
  }

  // Existing order lines grouped by name+variation, so the remove-quantity
  // stepper can't go past what's actually on the order even if the same
  // item appears as more than one line (e.g. added at different times).
  const currentItems = useMemo(() => {
    const map = new Map<string, { name: string; variation: string; quantity: number; price: number; priceHidden?: boolean }>();
    status.items.forEach((item) => {
      const key = itemKey(item.name, item.variation);
      const existing = map.get(key);
      if (existing) existing.quantity += item.quantity;
      else map.set(key, { name: item.name, variation: item.variation, quantity: item.quantity, price: item.price, priceHidden: item.priceHidden });
    });
    return Array.from(map.values());
  }, [status.items]);

  function setAddQty(product: PublicMenuProduct, qty: number) {
    setAddQuantities((previous) => {
      const next = new Map(previous);
      const key = itemKey(product.name, product.variation);
      // Each Dr/service is booked once - no quantities.
      if (qty <= 0) next.delete(key);
      else next.set(key, 1);
      return next;
    });
  }

  function setRemoveQty(item: { name: string; variation: string; quantity: number }, qty: number) {
    setRemoveQuantities((previous) => {
      const next = new Map(previous);
      const key = itemKey(item.name, item.variation);
      const clamped = Math.max(0, Math.min(qty, item.quantity));
      if (clamped <= 0) next.delete(key);
      else next.set(key, clamped);
      return next;
    });
  }

  const addItemsPayload = Array.from(addQuantities.entries()).map(([key, quantity]) => {
    const [name, variation] = key.split('::');
    return { name, variation, quantity };
  });
  const removeItemsPayload = Array.from(removeQuantities.entries()).map(([key, quantity]) => {
    const [name, variation] = key.split('::');
    return { name, variation, quantity };
  });
  const canSubmit = (addItemsPayload.length > 0 || removeItemsPayload.length > 0) && !submitting;

  async function submit() {
    if (!canSubmit) return;
    setSubmitting(true);
    setError('');
    try {
      const result = await requestOrderChange(shopId, status.id, {
        addItems: addItemsPayload.length > 0 ? addItemsPayload : undefined,
        removeItems: removeItemsPayload.length > 0 ? removeItemsPayload : undefined,
        note: note.trim() || undefined,
      });
      onSubmitted(result.customerChangeRequest);
      onClose();
    } catch (err) {
      const message = (err as { response?: { data?: { message?: string } } })?.response?.data?.message;
      setError(message || 'Could not send your request - please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  const productGroups = useMemo(() => groupMenuProducts(menu?.products || []), [menu]);
  const categories = useMemo(() => ['All', ...Array.from(new Set(productGroups.map((g) => g.category)))], [productGroups]);
  const [category, setCategory] = useState('All');
  const visibleGroups = category === 'All' ? productGroups : productGroups.filter((g) => g.category === category);
  const [pickerGroup, setPickerGroup] = useState<ProductGroup | null>(null);

  return (
    <div className="glass-overlay fixed inset-0 z-40 flex items-end sm:items-center sm:justify-center">
      <div className="glass-strong max-h-[92vh] w-full overflow-y-auto rounded-t-[28px] p-6 sm:max-w-lg sm:rounded-[28px]">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-black text-gray-900">Request a Change</h2>
          <button type="button" onClick={onClose}><X size={20} className="text-gray-400" /></button>
        </div>

        <div className={`mb-4 flex items-center gap-2 rounded-xl p-3 text-xs font-bold shadow-inner ${canAdd ? 'bg-indigo-50/80 text-indigo-800' : 'bg-gray-50/80 text-gray-500'}`}>
          <Clock size={14} className="shrink-0" />
          {canAdd
            ? `You can still add new items for the next ${formatCountdown(remaining)}.`
            : "The 5-minute window to add new items has passed - you can still ask to remove items below."}
        </div>

        {canAdd ? (
          <div className="mb-5">
            <p className="mb-2 text-xs font-black uppercase tracking-[0.14em] text-gray-400">Add Items</p>
            {menuLoading ? (
              <p className="py-3 text-center text-xs text-gray-400">Loading menu...</p>
            ) : (
              <>
                <div className="mb-2 flex gap-2 overflow-x-auto pb-1">
                  {categories.map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setCategory(cat)}
                      className={`shrink-0 rounded-full px-3 py-1.5 text-[11px] font-black transition ${category === cat ? 'glass-dark' : 'bg-white/50 text-gray-500 shadow-inner hover:bg-white/70'}`}
                    >
                      {cat}
                    </button>
                  ))}
                </div>
                <div className="space-y-2">
                  {visibleGroups.map((group) => {
                    // Same "one tile per name, picker for 2+ sizes" pattern
                    // as the main menu below and desktop's POSPage.tsx - see
                    // groupMenuProducts' own comment.
                    if (group.variations.length <= 1 && !group.hasOptions) {
                      const product = group.variations[0];
                      const key = itemKey(product.name, product.variation);
                      const qty = addQuantities.get(key) || 0;
                      return (
                        <div key={group.key} className="flex items-center justify-between rounded-xl bg-white/50 p-3 shadow-inner">
                          <div className="min-w-0">
                            <p className="truncate text-xs font-black text-gray-900">{product.name}{product.variation ? ` (${product.variation})` : ''}</p>
                            {product.priceHidden ? null : <p className="text-[11px] text-gray-400">{cs()}{formatter.format(product.price)}</p>}
                          </div>
                          <button type="button" onClick={() => setAddQty(product, qty > 0 ? 0 : 1)} className={`glass-pill flex shrink-0 items-center gap-1 rounded-full px-3 py-1.5 text-xs font-black transition hover:bg-white/70 ${qty > 0 ? 'text-rose-600' : 'text-gray-700'}`}>
                            {qty > 0 ? <><X size={13} /> Remove</> : <><Plus size={13} /> Add</>}
                          </button>
                        </div>
                      );
                    }
                    const groupQty = group.variations.reduce((sum, v) => sum + (addQuantities.get(itemKey(v.name, v.variation)) || 0), 0);
                    const pricedOptions = group.variations.filter((v) => !v.priceHidden);
                    const cheapest = pricedOptions.length ? Math.min(...pricedOptions.map((v) => v.price)) : 0;
                    return (
                      <button
                        key={group.key}
                        type="button"
                        onClick={() => setPickerGroup(group)}
                        className="flex w-full items-center justify-between rounded-xl bg-white/50 p-3 text-left shadow-inner"
                      >
                        <div className="min-w-0">
                          <p className="truncate text-xs font-black text-gray-900">{group.name}</p>
                          <p className="text-[11px] text-gray-400">{group.variations.length} sizes/options{pricedOptions.length ? ` - from ${cs()}${formatter.format(cheapest)}` : ''}</p>
                        </div>
                        <span className="glass-dark shrink-0 rounded-lg px-2.5 py-1.5 text-[10px] font-black">{groupQty > 0 ? `${groupQty} added` : 'Select'}</span>
                      </button>
                    );
                  })}
                  {visibleGroups.length === 0 ? <p className="py-3 text-center text-xs text-gray-400">No items in this category.</p> : null}
                </div>
              </>
            )}
          </div>
        ) : null}

        {pickerGroup ? (
          <VariationPickerSheet
            group={pickerGroup}
            inCart={(variation) => addQuantities.has(itemKey(variation.name, variation.variation))}
            onApply={(selected) => {
              const ids = new Set(selected.map((v) => v.id));
              pickerGroup.variations.forEach((v) => setAddQty(v, ids.has(v.id) ? 1 : 0));
              setPickerGroup(null);
            }}
            onClose={() => setPickerGroup(null)}
          />
        ) : null}

        <div className="mb-5">
          <p className="mb-2 text-xs font-black uppercase tracking-[0.14em] text-gray-400">Remove Items</p>
          <div className="space-y-2">
            {currentItems.map((item) => {
              const key = itemKey(item.name, item.variation);
              const qty = removeQuantities.get(key) || 0;
              return (
                <div key={key} className="flex items-center justify-between rounded-xl bg-white/50 p-3 shadow-inner">
                  <div className="min-w-0">
                    <p className="truncate text-xs font-black text-gray-900">{item.name}{item.variation ? ` (${item.variation})` : ''}</p>
                    {item.priceHidden ? null : <p className="text-[11px] text-gray-400">{cs()}{formatter.format(item.price)}</p>}
                  </div>
                  <button type="button" onClick={() => setRemoveQty(item, qty > 0 ? 0 : item.quantity)} className={`glass-pill flex shrink-0 items-center gap-1 rounded-full px-3 py-1.5 text-xs font-black transition hover:bg-white/70 ${qty > 0 ? 'text-rose-600' : 'text-gray-700'}`}>
                    {qty > 0 ? <><Check size={13} /> Will remove</> : <><X size={13} /> Remove</>}
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        <textarea
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Anything else to tell the clinic about this request..."
          rows={2}
          className="w-full rounded-xl border border-white/60 bg-white/50 px-4 py-3 text-sm shadow-inner outline-none transition focus:border-[#009AAE]"
        />

        {error ? <p className="mt-3 text-xs font-bold text-rose-600">{error}</p> : null}

        <button
          type="button"
          onClick={() => void submit()}
          disabled={!canSubmit}
          className="mt-4 w-full rounded-2xl border-[0.5px] border-white/50 bg-gradient-to-b from-[#A8E9F1] to-[#14BCD1] py-3.5 text-sm font-black text-black shadow-[inset_0_1px_0_rgba(255,255,255,0.6),inset_0_-3px_8px_rgba(0,110,125,0.4)] transition hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {submitting ? 'Sending Request...' : 'Send Request to Clinic'}
        </button>
      </div>
    </div>
  );
}

// The customer's own order-tracking section - shown right after placing
// an order, from a payment-gateway redirect, or automatically whenever
// this device still has an active order remembered for this shop (see the
// persistence effect in the default export below). Read-only for the
// order itself - there's no direct public edit endpoint - but a customer
// can ASK for changes via ChangeRequestModal above, which staff then has
// to explicitly approve before anything actually changes.
// Visual step-by-step tracker (Placed -> Confirmed -> Preparing -> Ready ->
// Completed) - trackingStatus (awaiting_confirmation/confirmed/preparing/
// ready) covers the first four; the fifth ("Completed") comes from the
// real `status` field instead, since trackingStatus has no "completed"
// value of its own (see Order.js's own comment - it only ever reaches
// "ready" before staff closes the order out for real via Complete
// Payment). Cancelled orders skip this entirely - the banner above already
// covers that case clearly.
const PROGRESS_STEPS: Array<{ key: string; label: string }> = [
  { key: 'awaiting_confirmation', label: 'Placed' },
  { key: 'confirmed', label: 'Confirmed' },
  { key: 'completed', label: 'Completed' },
];

function OrderProgressStepper({ status }: { status: PublicOrderStatus }) {
  if (status.status === 'cancelled') return null;
  const currentIndex =
    status.status === 'completed'
      ? PROGRESS_STEPS.length - 1
      : ['confirmed', 'preparing', 'ready'].includes(status.trackingStatus)
        ? 1
        : 0;

  return (
    <div className="mt-5 flex items-start">
      {PROGRESS_STEPS.map((step, index) => (
        <div key={step.key} className={`flex items-center ${index < PROGRESS_STEPS.length - 1 ? 'flex-1' : ''}`}>
          <div className="flex flex-col items-center">
            <div
              className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[10px] font-black shadow-inner ${
                index <= currentIndex ? 'bg-emerald-500 text-white' : 'bg-white/60 text-gray-400'
              }`}
            >
              {index <= currentIndex ? <Check size={13} /> : index + 1}
            </div>
            <span className={`mt-1 w-14 text-center text-[9px] font-bold leading-tight ${index <= currentIndex ? 'text-gray-700' : 'text-gray-300'}`}>
              {step.label}
            </span>
          </div>
          {index < PROGRESS_STEPS.length - 1 ? (
            <div className={`mx-1 mt-3.5 h-0.5 flex-1 ${index < currentIndex ? 'bg-emerald-500' : 'bg-gray-100'}`} />
          ) : null}
        </div>
      ))}
    </div>
  );
}

function OrderStatusPanel({
  shopId,
  orderId,
  onFinished,
  onStartNew,
}: {
  shopId: string;
  orderId: string;
  onFinished?: () => void;
  // Takes the patient back to the Drs/Services list to book again.
  onStartNew?: () => void;
}) {
  const navigate = useNavigate();
  const [status, setStatus] = useState<PublicOrderStatus | null>(null);
  const [error, setError] = useState('');
  const finishedRef = useRef(false);
  const [showChangeModal, setShowChangeModal] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function poll() {
      try {
        const result = await fetchPublicOrderStatus(shopId, orderId);
        if (cancelled) return;
        setStatus(result);
        // "Finished" = staff has completed or cancelled it (same boundary
        // publicOrderController.js's one-active-order-per-phone check
        // uses: status !== "pending") - once that happens there's nothing
        // left to track, so free up this device to remember/place a new
        // order instead of holding onto a dead one forever.
        if (result.status !== 'pending' && !finishedRef.current) {
          finishedRef.current = true;
          onFinished?.();
        }
      } catch {
        if (!cancelled) setError("Couldn't load this appointment.");
      }
    }
    void poll();
    const intervalId = window.setInterval(poll, 8000);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shopId, orderId]);

  if (error) {
    return (
      <div className="glass-app-bg flex min-h-screen items-center justify-center p-6 text-center text-sm font-bold text-gray-500">{error}</div>
    );
  }
  if (!status) {
    return <div className="glass-app-bg flex min-h-screen items-center justify-center text-sm font-bold text-gray-500">Loading your appointment...</div>;
  }

  const tracking = TRACKING_LABELS[status.trackingStatus] || TRACKING_LABELS.awaiting_confirmation;
  const isFinished = status.status !== 'pending';
  // Once the kitchen has actually started on it (preparing/ready) or it's
  // cancelled, changes stop being requestable at all - same boundary
  // publicOrderController.js's requestOrderChange enforces server-side.
  const canRequestChange = !isFinished && ['awaiting_confirmation', 'confirmed'].includes(status.trackingStatus);
  const changeRequest = status.customerChangeRequest;
  return (
    <div className="glass-app-bg min-h-screen p-6">
      <div className="glass-strong mx-auto max-w-md rounded-[28px] p-8 text-center">
        <CheckCircle2 className="mx-auto mb-3 text-emerald-500" size={56} />
        <h1 className="text-2xl font-black text-gray-900">Appointment #{status.dailyOrderNumber}</h1>
        <div className={`mt-4 rounded-2xl px-4 py-3 text-sm font-black shadow-inner ${status.status === 'cancelled' ? TRACKING_LABELS.cancelled.tone : tracking.tone}`}>
          {status.status === 'cancelled' ? TRACKING_LABELS.cancelled.label : status.status === 'completed' ? 'Appointment completed - thank you!' : tracking.label}
        </div>

        {!isFinished && status.trackingStatus === 'awaiting_confirmation' ? (
          <ConfirmationNotice phones={status.contactNumbers || ''} />
        ) : null}
        {!isFinished && status.trackingStatus !== 'awaiting_confirmation' && status.trackingStatus !== 'cancelled' ? (
          <div className="mt-4 rounded-2xl border-2 border-emerald-300 bg-emerald-50 px-4 py-4 text-left">
            <p className="text-lg font-black text-emerald-800">Your appointment is CONFIRMED</p>
            <p className="mt-1 text-sm font-bold text-emerald-700">The confirmation message has been sent to you on WhatsApp.</p>
          </div>
        ) : null}

        <OrderProgressStepper status={status} />

        <div className="mt-6 space-y-1.5 rounded-[20px] bg-white/50 p-4 text-left text-sm shadow-inner">
          {status.items.map((item, index) => (
            <div key={`${item.name}-${index}`} className="flex justify-between gap-3">
              <span className="text-gray-600">{item.quantity}x {item.name}{item.variation ? ` (${item.variation})` : ''}</span>
              {item.priceHidden ? null : <span className="shrink-0 font-black text-gray-900">{cs()}{formatter.format(item.price * item.quantity)}</span>}
            </div>
          ))}
        </div>

        <div className="mt-3 space-y-2 rounded-[20px] bg-white/50 p-4 text-left text-sm shadow-inner">
          {status.table ? <div className="flex justify-between"><span className="text-gray-500">Table</span><span className="font-black">{formatTableLabel(status.table)}</span></div> : null}
          {status.address ? <div className="flex justify-between gap-3"><span className="shrink-0 text-gray-500">Address</span><span className="text-right font-black">{status.address}</span></div> : null}
          {status.pricesHidden ? null : <div className="flex justify-between"><span className="text-gray-500">Subtotal</span><span className="font-black">{cs()}{formatter.format(status.subtotal)}</span></div>}
          {!status.pricesHidden && status.otherCharges > 0 ? (
            <div className="flex justify-between"><span className="text-gray-500">Other Charges</span><span className="font-black">{cs()}{formatter.format(status.otherCharges)}</span></div>
          ) : null}
          {status.pricesHidden ? null : <div className="flex justify-between"><span className="text-gray-500">Total</span><span className="font-black">{cs()}{formatter.format(status.total)}</span></div>}
          <div className="flex justify-between"><span className="text-gray-500">Payment Method</span><span className="font-black">{status.paymentMethod}</span></div>
          <div className="flex justify-between"><span className="text-gray-500">Payment Status</span><span className="font-black capitalize">{status.paymentStatus.replace('_', ' ')}</span></div>
        </div>

        {status.orderType === 'Delivery' && status.assignedRider ? (
          <div className="mt-3 flex items-center gap-3 rounded-2xl bg-indigo-50/80 p-4 text-left shadow-inner">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-indigo-600 text-white"><Bike size={16} /></div>
            <div className="min-w-0 flex-1">
              <p className="text-[10px] font-black uppercase tracking-[0.14em] text-indigo-400">Your Rider</p>
              <p className="truncate text-sm font-black text-indigo-900">{status.assignedRider.name || 'Assigned'}</p>
            </div>
            <a href={`tel:${status.assignedRider.phone}`} className="flex shrink-0 items-center gap-1 rounded-xl bg-indigo-600 px-3 py-2 text-[11px] font-black text-white transition hover:brightness-110">
              <Phone size={12} /> Call
            </a>
          </div>
        ) : null}

        {changeRequest && changeRequest.status === 'pending' ? (
          <div className="mt-3 rounded-2xl bg-amber-50/80 p-4 text-left text-xs font-bold text-amber-800 shadow-inner">
            <p>Your change request is waiting for the clinic's approval:</p>
            <ul className="mt-1.5 space-y-0.5">
              {changeRequest.addItems.map((item, index) => (
                <li key={`add-${index}`}>+ {item.quantity}x {item.name}{item.variation ? ` (${item.variation})` : ''}</li>
              ))}
              {changeRequest.removeItems.map((item, index) => (
                <li key={`remove-${index}`}>− {item.quantity}x {item.name}{item.variation ? ` (${item.variation})` : ''}</li>
              ))}
            </ul>
          </div>
        ) : changeRequest && changeRequest.status === 'rejected' ? (
          <div className="mt-3 rounded-2xl bg-rose-50/80 p-4 text-left text-xs font-bold text-rose-700 shadow-inner">
            Your last change request was declined{changeRequest.note ? `: ${changeRequest.note}` : '.'}
          </div>
        ) : changeRequest && changeRequest.status === 'approved' ? (
          <div className="mt-3 rounded-2xl bg-emerald-50/80 p-4 text-left text-xs font-bold text-emerald-700 shadow-inner">
            Your last change request was approved and is reflected in your appointment above.
          </div>
        ) : null}

        {canRequestChange && (!changeRequest || changeRequest.status !== 'pending') ? (
          <button
            type="button"
            onClick={() => setShowChangeModal(true)}
            className="glass-pill mt-5 flex w-full items-center justify-center gap-2 rounded-2xl py-3.5 text-sm font-black text-gray-800 transition hover:bg-white/70"
          >
            <Edit3 size={15} /> Add or Remove Items
          </button>
        ) : null}

        {isFinished ? (
          <button
            type="button"
            onClick={() => {
              clearSavedOrderId(shopId);
              if (onStartNew) onStartNew();
              else navigate(`/order/${shopId}`, { replace: true });
            }}
            className="glass-dark mt-3 flex w-full items-center justify-center gap-2 rounded-2xl py-3.5 text-sm font-black transition hover:brightness-110"
          >
            <RotateCcw size={15} /> Start a New Appointment
          </button>
        ) : (
          <p className="mt-5 text-[11px] font-semibold text-gray-400">This page updates automatically - no need to refresh.</p>
        )}
      </div>

      {showChangeModal ? (
        <ChangeRequestModal
          shopId={shopId}
          status={status}
          onClose={() => setShowChangeModal(false)}
          onSubmitted={(request) => setStatus((previous) => (previous ? { ...previous, customerChangeRequest: request } : previous))}
        />
      ) : null}
    </div>
  );
}

// A persistent "Menu" / "Track Order" tab strip - shown whenever this
// device has an active order, so a customer can flip back and forth
// between browsing the menu and checking their order's progress without
// losing either. Previously, having an active order forced the customer
// straight into (and stuck on) the tracking view with no way back to the
// menu at all - this just wraps both existing full-page views behind a
// lightweight local tab instead of a route change, so switching is instant
// and doesn't re-fetch the menu each time.
function CustomerShell({
  shopId,
  activeOrderId,
  onOrderFinished,
  onStartNew,
}: {
  shopId: string;
  activeOrderId: string;
  onOrderFinished: () => void;
  onStartNew: () => void;
}) {
  const [tab, setTab] = useState<'track' | 'menu'>('track');
  return (
    <div className="glass-app-bg min-h-screen">
      <div className="glass-dark sticky top-0 z-30 flex gap-1.5 rounded-b-[24px] p-2">
        <button
          type="button"
          onClick={() => setTab('menu')}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-xl py-2.5 text-xs font-black transition ${
            tab === 'menu' ? 'bg-[#00B0C7] text-black' : 'text-white/60 hover:text-white'
          }`}
        >
          <UtensilsCrossed size={14} /> Drs/Services
        </button>
        <button
          type="button"
          onClick={() => setTab('track')}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-xl py-2.5 text-xs font-black transition ${
            tab === 'track' ? 'bg-[#00B0C7] text-black' : 'text-white/60 hover:text-white'
          }`}
        >
          <Clock size={14} /> Track Appointment
        </button>
      </div>
      {tab === 'track' ? (
        <OrderStatusPanel shopId={shopId} orderId={activeOrderId} onFinished={onOrderFinished} onStartNew={onStartNew} />
      ) : (
        <CustomerOrderingFlow shopId={shopId} />
      )}
    </div>
  );
}

export default function CustomerOrderPage() {
  const params = useParams<{ shopId: string; orderId?: string }>();
  const navigate = useNavigate();
  const shopId = params.shopId || '';

  // Swap the page's <link rel="manifest"> to this shop's own per-shop
  // manifest (see publicOrderController.js's getManifest) and register the
  // installability service worker - both scoped to ONLY this customer-
  // facing page mounting, never touching the staff dashboard/Electron
  // shell's own generic /manifest.json or lack of a service worker. Runs
  // for both the ordering flow and the status-tracking deep link below,
  // since a customer could land on either first.
  useEffect(() => {
    if (!shopId || typeof document === 'undefined') return;

    // Built from the same resolved API base as every other public-order
    // call (see public-order-api.ts's getShopOrderingUrl) - NOT a
    // hardcoded "/api/..." root path, because a shop deployed behind an
    // nginx path prefix (e.g. VITE_API_URL=https://host/pos/api) needs
    // that same "/pos" prefix here too, or the manifest 404s in production
    // even though it works fine in local dev without a prefix.
    const candidates = getApiBaseCandidates();
    const apiBase = candidates.find((base) => !base.includes('localhost')) || candidates[0] || '';
    const link = document.querySelector('link[rel="manifest"]');
    const previousHref = link?.getAttribute('href') || null;
    if (link && apiBase) link.setAttribute('href', `${apiBase}/public/${shopId}/manifest.json`);

    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      // Relative (no leading "/") so it resolves against the CURRENT page
      // URL rather than the site root - correct both for a bare-root
      // deployment and one served under a path prefix like "/pos/".
      navigator.serviceWorker.register('sw.js').catch(() => {
        // Non-fatal - the page still works fully as a plain web page, it
        // just won't offer the "Add to Home Screen" install prompt.
      });
    }

    return () => {
      if (link && previousHref) link.setAttribute('href', previousHref);
    };
  }, [shopId]);

  // Persisted "active order" session - lets a customer close the tab/app
  // entirely and reopen the bare /order/:shopId link (not a specific
  // status deep link) and still land straight on their order's tracking
  // view, instead of the menu, for as long as that order is still active.
  // There's only ever one to remember per shop, since a phone can only
  // have one active order at a time now (see publicOrderController.js's
  // createOrder). Cleared automatically once OrderStatusPanel observes the
  // order leave "pending" (completed/cancelled).
  const [resolvedOrderId, setResolvedOrderId] = useState<string | null>(params.orderId || null);
  const [resolving, setResolving] = useState(!params.orderId);

  useEffect(() => {
    if (!shopId) {
      setResolving(false);
      return;
    }
    if (params.orderId) {
      // Explicit deep link (payment-gateway redirect, a shared/bookmarked
      // status link) - remember it too, so a later bare reopen of
      // /order/:shopId also resumes tracking it.
      saveActiveOrderId(shopId, params.orderId);
      setResolvedOrderId(params.orderId);
      setResolving(false);
      return;
    }

    let cancelled = false;
    (async () => {
      const savedId = readSavedOrderId(shopId);
      if (!savedId) {
        if (!cancelled) {
          setResolvedOrderId(null);
          setResolving(false);
        }
        return;
      }
      try {
        const status = await fetchPublicOrderStatus(shopId, savedId);
        if (cancelled) return;
        if (status.status !== 'pending') {
          // Already finished (customer might have tracked it to
          // completion on a different visit) - nothing left to resume.
          clearSavedOrderId(shopId);
          setResolvedOrderId(null);
        } else {
          setResolvedOrderId(savedId);
        }
      } catch {
        // Order no longer exists/invalid - drop the stale reference and
        // fall through to the ordering flow instead of getting stuck.
        if (!cancelled) {
          clearSavedOrderId(shopId);
          setResolvedOrderId(null);
        }
      } finally {
        if (!cancelled) setResolving(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [shopId, params.orderId]);

  if (resolving) {
    return <div className="glass-app-bg flex min-h-screen items-center justify-center text-sm font-bold text-gray-500">Loading...</div>;
  }
  if (resolvedOrderId) {
    return (
      <CustomerShell
        shopId={shopId}
        activeOrderId={resolvedOrderId}
        onOrderFinished={() => clearSavedOrderId(shopId)}
        onStartNew={() => {
          clearSavedOrderId(shopId);
          setResolvedOrderId(null);
          if (params.orderId) navigate(`/order/${shopId}`, { replace: true });
        }}
      />
    );
  }
  return <CustomerOrderingFlow shopId={shopId} />;
}

function CustomerOrderingFlow({ shopId }: { shopId: string }) {
  const navigate = useNavigate();
  const [menu, setMenu] = useState<PublicMenuResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const [category, setCategory] = useState('All');
  const [cart, setCart] = useState<Map<string, CartLine>>(new Map());
  const [showCart, setShowCart] = useState(false);

  const [orderType] = useState<OrderType>('TakeAway');
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  // The number belongs to a saved patient: name comes from the clinic's
  // records (locked), so one number never turns into two patients.
  const [knownName, setKnownName] = useState('');
  const [customerAddress, setCustomerAddress] = useState('');
  const [note, setNote] = useState('');
  const [paymentMethod] = useState<'Cash' | 'Online' | 'JazzCash' | 'EasyPaisa'>('Cash');
  // Dr appointment slot - same picker as the staff POS screen. Booked
  // times come from the server (times only, never who booked them).
  const [appointmentDate, setAppointmentDate] = useState(() => todayISO());
  const [appointmentTime, setAppointmentTime] = useState('');
  const [bookedSlots, setBookedSlots] = useState<Set<string>>(new Set());
  // Dr/Service leave for the picked date (Availability page).
  const [leaveDay, setLeaveDay] = useState(false);
  const [leaveSlots, setLeaveSlots] = useState<Set<string>>(new Set());
  const [leaveDays, setLeaveDays] = useState<Array<{ date: string; fullDay: boolean; times: string[] }>>([]);
  // Extra availability outside the routine (Dr Availability page).
  const [extraDay, setExtraDay] = useState<ExtraDay>(NO_EXTRA);
  const [extraDays, setExtraDays] = useState<Array<{ date: string; fullDay: boolean; times: string[] }>>([]);
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [slotsRefreshKey, setSlotsRefreshKey] = useState(0);
  const timeSlots = useTimeSlots();

  const [activeOrderWarning, setActiveOrderWarning] = useState<{ id: string; orderType: string; table: string; dailyOrderNumber: number } | null>(null);
  const phoneCheckTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [placing, setPlacing] = useState(false);
  const [placeError, setPlaceError] = useState('');
  const [placedOrder, setPlacedOrder] = useState<PublicOrderResult | null>(null);
  const [installPromptEvent, setInstallPromptEvent] = useState<any>(null);
  const [showIosInstallHint, setShowIosInstallHint] = useState(false);

  useEffect(() => {
    if (!shopId) {
      setLoadError('This ordering link is invalid.');
      setLoading(false);
      return;
    }
    (async () => {
      try {
        const result = await fetchPublicMenu(shopId);
        // Slots follow the clinic hours set in Settings.
        setClinicHours(result.clinicStart, result.clinicEnd, false);
        setClinicMoney(result.currency, result.poweredBy, false);
        setMenu(result);
      } catch (err) {
        const message = (err as { response?: { data?: { message?: string } } })?.response?.data?.message;
        setLoadError(message || "Couldn't load this clinic's menu. Please try again.");
      } finally {
        setLoading(false);
      }
    })();
  }, [shopId]);

  // The browser's own "Add to Home Screen" prompt (Chrome/Edge/Android) -
  // captured here so the Install button below can trigger it on demand
  // instead of waiting for the browser's own mini-infobar. Safari/iOS has
  // no such event at all (its install is the manual Share > Add to Home
  // Screen flow) - the button just doesn't do anything there, which is
  // fine since iOS users already see that option in their share sheet.
  useEffect(() => {
    function handler(event: Event) {
      event.preventDefault();
      setInstallPromptEvent(event);
    }
    window.addEventListener('beforeinstallprompt', handler);
    return () => window.removeEventListener('beforeinstallprompt', handler);
  }, []);

  // iOS Safari never fires beforeinstallprompt at all (an Apple platform
  // restriction, not something any website can work around) - so the
  // Install button above would just silently never appear there, leaving
  // an iPhone customer with no visible way to add this to their home
  // screen. This shows the manual steps instead (Share -> Add to Home
  // Screen), and skips itself entirely once the page is already running
  // installed (navigator.standalone - the flag iOS sets on a launched
  // home-screen app - or the standard matchMedia check other installed
  // PWAs use).
  useEffect(() => {
    const ua = window.navigator.userAgent;
    const isIos = /iphone|ipad|ipod/i.test(ua) && !(window as any).MSStream;
    const isStandalone = (window.navigator as any).standalone === true || window.matchMedia('(display-mode: standalone)').matches;
    setShowIosInstallHint(isIos && !isStandalone);
  }, []);

  // Checked regardless of which order type is currently selected - the
  // one-active-order-per-phone restriction applies across Dine-In/
  // Takeaway/Delivery alike now (see publicOrderController.js's
  // createOrder), not just Dine-In table reservations.
  useEffect(() => {
    if (customerPhone.replace(/\D/g, '').length < 10) {
      setActiveOrderWarning(null);
      if (knownName) {
        setKnownName('');
        setCustomerName('');
      }
      return;
    }
    if (phoneCheckTimeoutRef.current) clearTimeout(phoneCheckTimeoutRef.current);
    phoneCheckTimeoutRef.current = setTimeout(async () => {
      try {
        const status = await fetchPublicCustomerStatus(shopId, customerPhone);
        const saved = String(status.knownName || '').trim();
        if (saved) {
          setKnownName(saved);
          setCustomerName(saved);
        } else if (knownName) {
          setKnownName('');
          setCustomerName('');
        }
        setActiveOrderWarning(
          status.hasActiveOrder && status.order
            ? { id: status.order.id, orderType: status.order.orderType, table: status.order.table, dailyOrderNumber: status.order.dailyOrderNumber }
            : null,
        );
      } catch {
        setActiveOrderWarning(null);
      }
    }, 400);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shopId, customerPhone]);

  const products = menu?.products || [];
  // Drs the clinic books itself aren't offered for a Service online either.
  const bookableProducts = products.filter((p) => !p.bookingOff);
  // Category -> product name -> size/variation, same three-level browse as
  // desktop's POSPage.tsx (see groupMenuProducts' own comment) - "Pizza"
  // (category) contains "Special Pizza" (one tile/group), which opens a
  // picker for Small/Medium/Large (variations) if it has more than one.
  const productGroups = useMemo(() => groupMenuProducts(products), [products]);
  const categories = useMemo(() => ['All', ...Array.from(new Set(productGroups.map((g) => g.category)))], [productGroups]);
  const visibleGroups = useMemo(
    () => (category === 'All' ? productGroups : productGroups.filter((g) => g.category === category)),
    [productGroups, category],
  );
  const [variationPickerGroup, setVariationPickerGroup] = useState<ProductGroup | null>(null);

  const cartLines = Array.from(cart.values());
  const cartCount = cartLines.reduce((sum, line) => sum + line.quantity, 0);
  const cartTotal = cartLines.reduce((sum, line) => sum + line.product.price * line.quantity, 0);
  // A Dr / Service whose price the clinic hides is in the cart - no total.
  const cartPriceHidden = cartLines.some((line) => line.product.priceHidden);
  // The Dr in the cart. For a Service, the patient picks the Dr who will
  // do it (from the Drs set in Manage Appointments) and books in that Dr's
  // own slots. A Service with no Drs in the clinic keeps its own slots.
  const cartDrName = cartLines.find((line) => isDoctorProduct(line.product))?.product.name || '';
  const cartService = !cartDrName ? cartLines[0]?.product || null : null;
  const serviceDrs = useMemo(() => drsForService(cartService, bookableProducts), [cartService, products]);
  const [serviceDoctor, setServiceDoctor] = useState('');
  useEffect(() => {
    if (serviceDoctor && !serviceDrs.some((d) => d.name === serviceDoctor)) setServiceDoctor('');
  }, [serviceDrs, serviceDoctor]);
  const needsDoctorPick = !!cartService && serviceDrs.length > 0;
  const doctorName = cartDrName || (cartService ? (needsDoctorPick ? serviceDoctor : cartService.name) : '');
  const offToday = useMemo(() => new Set(menu?.offToday || []), [menu]);
  const extraToday = useMemo(() => new Set(menu?.extraToday || []), [menu]);
  // Weekly schedule of the Dr/Service being booked (Manage Appointments).
  const bookedSchedule = scheduleOf(products.find((p) => p.name === doctorName));
  const notWorkingDay = !!doctorName && !dayOpen(bookedSchedule, appointmentDate, extraDay);
  const scheduleText = describeSchedule(bookedSchedule);
  useEffect(() => {
    if (appointmentTime && (notWorkingDay || !slotOpen(bookedSchedule, appointmentDate, appointmentTime, extraDay))) setAppointmentTime('');
  }, [notWorkingDay, bookedSchedule, appointmentDate, extraDay, appointmentTime]);

  useEffect(() => {
    if (!doctorName || !appointmentDate) {
      setBookedSlots(new Set());
      setLeaveDay(false);
      setLeaveSlots(new Set());
      setLeaveDays([]);
      setExtraDay(NO_EXTRA);
      setExtraDays([]);
      return;
    }
    let cancelled = false;
    setSlotsLoading(true);
    fetchPublicBookedSlots(shopId, doctorName, appointmentDate)
      .then((info) => {
        if (cancelled) return;
        const set = new Set(info.booked);
        const off = new Set(info.leave?.times || []);
        const fullDay = !!info.leave?.fullDay;
        setBookedSlots(set);
        setLeaveDay(fullDay);
        setLeaveSlots(off);
        setLeaveDays(info.leaveDays);
        setExtraDay(info.extra ? { fullDay: !!info.extra.fullDay, times: new Set(info.extra.times || []) } : NO_EXTRA);
        setExtraDays(info.extraDays);
        setAppointmentTime((current) => (current && (fullDay || set.has(current) || off.has(current)) ? '' : current));
      })
      .catch(() => {
        if (!cancelled) {
          setBookedSlots(new Set());
          setLeaveDay(false);
          setLeaveSlots(new Set());
          setExtraDay(NO_EXTRA);
        }
      })
      .finally(() => {
        if (!cancelled) setSlotsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [shopId, doctorName, appointmentDate, slotsRefreshKey]);

  function cartKey(product: PublicMenuProduct) {
    return `${product.name}::${product.variation}`;
  }

  function addToCart(product: PublicMenuProduct) {
    setCart((previous) => {
      const next = new Map(previous);
      const key = cartKey(product);
      const existing = next.get(key);
      // Each Dr/service is booked once - no quantities.
      if (existing) return previous;
      next.set(key, { product, quantity: 1 });
      return next;
    });
  }

  function changeQuantity(product: PublicMenuProduct, delta: number) {
    setCart((previous) => {
      const next = new Map(previous);
      const key = cartKey(product);
      const existing = next.get(key);
      if (!existing) return next;
      const quantity = existing.quantity + delta;
      if (quantity <= 0) next.delete(key);
      else next.set(key, { ...existing, quantity });
      return next;
    });
  }

  // Same behavior as desktop's handleGroupClick - a single-variation group
  // (the vast majority of items) adds straight to the cart; only a group
  // with 2+ sizes/options opens the picker.
  function handleGroupTap(group: ProductGroup) {
    if (group.variations.length <= 1 && !group.hasOptions) {
      addToCart(group.variations[0]);
      return;
    }
    setVariationPickerGroup(group);
  }

  const phoneDigits = customerPhone.replace(/\D/g, '');
  const canSubmit =
    cartCount > 0 &&
    menu?.isOpen &&
    customerName.trim().length >= 2 &&
    phoneDigits.length >= 10 &&
    (orderType !== 'Delivery' || customerAddress.trim().length >= 5) &&
    (!needsDoctorPick || !!serviceDoctor) &&
    (!doctorName || (!leaveDay && !notWorkingDay && !!appointmentTime && slotOpen(bookedSchedule, appointmentDate, appointmentTime, extraDay) && !bookedSlots.has(appointmentTime) && !leaveSlots.has(appointmentTime) && !isSlotInPast(appointmentDate, appointmentTime)));

  async function handlePlaceOrder() {
    if (!canSubmit || placing) return;
    setPlacing(true);
    setPlaceError('');
    try {
      // Mandatory for Delivery - see publicOrderController.js's createOrder,
      // which rejects the request server-side either way if this is
      // missing. Placing the order is blocked entirely until location is
      // actually captured; there's no "skip" path anymore.
      let location: { lat: number; lng: number; accuracy?: number } | undefined;
      if (orderType === 'Delivery') {
        const locationResult = await captureLocation();
        if (!locationResult.ok) {
          setPlaceError(LOCATION_ERROR_MESSAGE[locationResult.reason]);
          setPlacing(false);
          return;
        }
        location = { lat: locationResult.lat, lng: locationResult.lng, accuracy: locationResult.accuracy };
      }
      const result = await createPublicOrder(shopId, {
        orderType,
        customer: { name: customerName.trim(), phone: customerPhone.trim(), address: customerAddress.trim() },
        paymentMethod,
        note: note.trim(),
        items: cartLines.map((line) => ({ name: line.product.name, variation: line.product.variation, quantity: line.quantity })),
        location,
        ...(doctorName ? { appointmentDate, appointmentTime } : {}),
        ...(needsDoctorPick && serviceDoctor ? { appointmentDoctor: serviceDoctor } : {}),
      });

      // Remembered immediately (not just once the status panel mounts) so
      // even a payment-gateway redirect that fails to come back still
      // leaves this device tracking the right order.
      saveActiveOrderId(shopId, result.id);

      if (result.requiresOnlinePayment && result.paymentMethod) {
        const provider = result.paymentMethod === 'JazzCash' ? 'jazzcash' : 'easypaisa';
        const redirect = await initiatePublicPayment(shopId, result.id, provider);
        redirectToGateway(redirect);
        return; // Browser is navigating away to the gateway now.
      }

      setPlacedOrder(result);
    } catch (err) {
      const data = (err as { response?: { data?: { message?: string; reason?: string } } })?.response?.data;
      if (data?.reason === 'slot_taken' || data?.reason === 'on_leave') {
        setAppointmentTime('');
        setSlotsRefreshKey((key) => key + 1);
      }
      setPlaceError(data?.message || 'Could not place your appointment - please try again.');
    } finally {
      setPlacing(false);
    }
  }

  if (loading) {
    return <div className="glass-app-bg flex min-h-screen items-center justify-center text-sm font-bold text-gray-500">Loading menu...</div>;
  }
  if (loadError) {
    return (
      <div className="glass-app-bg flex min-h-screen items-center justify-center p-6 text-center">
        <div className="glass-strong rounded-[28px] p-8">
          <AlertCircle className="mx-auto mb-3 text-rose-500" size={40} />
          <p className="font-bold text-gray-700">{loadError}</p>
        </div>
      </div>
    );
  }
  if (placedOrder) {
    return (
      <OrderStatusPanel
        shopId={shopId}
        orderId={placedOrder.id}
        onFinished={() => clearSavedOrderId(shopId)}
        onStartNew={() => {
          setPlacedOrder(null);
          setCart(new Map());
          setAppointmentTime('');
          setSlotsRefreshKey((key) => key + 1);
          window.scrollTo({ top: 0 });
        }}
      />
    );
  }

  return (
    <div className="glass-app-bg min-h-screen pb-28">
      <header className="glass-dark sticky top-0 z-20 rounded-b-[28px] px-5 py-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-xl font-black">{menu?.shopName || 'Menu'}</h1>
            <p className="text-xs font-semibold text-white/60">Book your appointment online</p>
          </div>
          <div className="flex items-center gap-2">
          <RefreshAppButton dark />
          {installPromptEvent ? (
            <button
              type="button"
              onClick={async () => {
                installPromptEvent.prompt();
                await installPromptEvent.userChoice;
                setInstallPromptEvent(null);
              }}
              className="flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-2 text-xs font-black transition hover:bg-white/20"
            >
              <Download size={14} /> Install
            </button>
          ) : null}
          </div>
        </div>
      </header>

      {!menu?.isOpen ? (
        <div className="glass mx-5 mt-4 flex items-center gap-2 rounded-2xl p-4 text-xs font-bold text-amber-800">
          <AlertCircle size={16} /> This clinic is currently closed and isn't taking appointments right now.
        </div>
      ) : null}

      {showIosInstallHint ? (
        <div className="glass mx-5 mt-4 flex items-start gap-2 rounded-2xl p-4 text-xs font-bold text-gray-700">
          <Share size={16} className="mt-0.5 shrink-0 text-indigo-600" />
          <span className="flex-1">
            Add this to your Home Screen: tap the <b>Share</b> button below, then <b>Add to Home Screen</b>.
          </span>
          <button type="button" onClick={() => setShowIosInstallHint(false)} className="shrink-0 text-gray-400">
            <X size={16} />
          </button>
        </div>
      ) : null}

      <div className="flex flex-wrap gap-1.5 px-5 py-4">
        {categories.map((cat) => (
          <button
            key={cat}
            type="button"
            onClick={() => setCategory(cat)}
            className={`shrink-0 whitespace-nowrap rounded-full px-4 py-2 text-xs font-black transition ${category === cat ? 'glass-dark' : 'bg-white/50 text-gray-600 shadow-inner hover:bg-white/70'}`}
          >
            {cat}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-2 gap-3 px-5 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
        {visibleGroups.map((group) => {
          // A single-variation group behaves exactly like before (its own
          // quantity stepper, unambiguous which product it refers to). A
          // multi-variation group ("Special Pizza" -> Small/Medium/Large)
          // shows a "from $X" price and always opens the size picker on
          // tap, same as desktop - no inline stepper on the tile itself
          // since it wouldn't be clear which size it's adjusting.
          const hasVariations = group.variations.length > 1 || Boolean(group.hasOptions);
          const single = group.variations[0];
          const line = !hasVariations ? cart.get(cartKey(single)) : undefined;
          const groupCartCount = hasVariations
            ? group.variations.reduce((sum, v) => sum + (cart.get(cartKey(v))?.quantity || 0), 0)
            : 0;
          const pricedOptions = group.variations.filter((v) => !v.priceHidden);
          const cheapest = pricedOptions.length ? Math.min(...pricedOptions.map((v) => v.price)) : 0;
          // No photo added -> the "no DP" placeholder (person / tooth).
          const imageUrl = getProductImageUrl(group.image) || placeholderImage(group);
          return (
            <div key={group.key} className="rounded-[20px] border-[0.5px] border-white/50 bg-gradient-to-br from-white/70 to-white/30 p-3 backdrop-blur-xl backdrop-saturate-150 shadow-[inset_0_1px_0_rgba(255,255,255,0.9),inset_0_-3px_8px_rgba(15,23,42,0.12)] transition hover:-translate-y-0.5">
              {/* Same colored icon tile POSPage.tsx's own product grid uses
                  on desktop (see getProductImageUrl's own comment for why a
                  relative path is required, not "/products/...") - keeps
                  this page visually identical to the shop's real catalog
                  instead of a plain photo grid, and still shows a sensible
                  placeholder for the (rare) product with no icon set. */}
              <div className={`mb-2 flex aspect-[4/3] w-full items-center justify-center overflow-hidden rounded-[14px] p-2 shadow-inner ${group.color || 'bg-indigo-50'}`}>
                {imageUrl ? (
                  <img src={imageUrl} alt={group.name} className="h-full w-full object-contain" />
                ) : (
                  <UtensilsCrossed className="text-black/30" size={28} strokeWidth={1.5} />
                )}
              </div>
              <p className="text-sm font-black text-gray-900">{group.name}</p>
              {group.variations.find((v) => v.workAs)?.workAs ? (
                <p className="mt-0.5 inline-flex max-w-full items-center rounded-full bg-[#EBFAFC] px-2.5 py-0.5 text-[11px] font-bold text-[#007F90]">
                  <span className="truncate">{firstWorkAsLine(group.variations.find((v) => v.workAs)?.workAs)}</span>
                </p>
              ) : null}
              {(() => {
                // A Service: which Drs do it, and who's in today.
                const drs = drsForService(single, bookableProducts);
                if (drs.length === 0) return null;
                const inNow = drs.filter((d) => inToday(d, offToday, extraToday)).map((d) => d.name);
                return (
                  <div className="mt-1 space-y-0.5">
                    <p className="truncate text-[10px] font-bold text-gray-500" title={drs.map((d) => d.name).join(', ')}>By: {drs.map((d) => d.name).join(', ')}</p>
                    <p className={`truncate text-[10px] font-black ${inNow.length ? 'text-emerald-600' : 'text-gray-400'}`}>
                      {inNow.length ? `Today: ${inNow.join(', ')}` : 'No Dr in today'}
                    </p>
                  </div>
                );
              })()}
              {drsForService(single, bookableProducts).length > 0 ? null : !hasVariations || new Set(group.variations.map((v) => JSON.stringify(scheduleOf(v)))).size === 1 ? (
                <ScheduleInfo product={single} />
              ) : (
                <p className="mt-1 flex items-center gap-1 text-[10px] font-bold text-gray-500"><Clock size={11} className="text-[#007F90]" /> Days differ per option - tap Select</p>
              )}
              <CardDetails text={group.description || group.variations.find((v) => v.description)?.description || ''} />
              <p className="text-[11px] text-gray-400">{hasVariations ? `${group.variations.length} sizes/options` : single.variation}</p>
              {(hasVariations ? pricedOptions.length === 0 : single.priceHidden) ? null : (
                <p className="mt-1 text-sm font-black text-gray-900">{hasVariations ? `From ${cs()}${formatter.format(cheapest)}` : `${cs()}${formatter.format(single.price)}`}</p>
              )}
              {group.variations.some((v) => v.bookingOff) ? (
                <button type="button" disabled title="This one is booked by the clinic - please call to book." className="mt-2 w-full cursor-not-allowed rounded-xl bg-gray-100 py-2 text-xs font-black text-gray-400 ring-1 ring-gray-200">
                  Book at clinic (call us)
                </button>
              ) : hasVariations ? (
                <button type="button" onClick={() => handleGroupTap(group)} className="mt-2 w-full rounded-xl border-[0.5px] border-white/50 bg-gradient-to-b from-[#A8E9F1] to-[#14BCD1] py-2 text-xs font-black text-black shadow-[inset_0_1px_0_rgba(255,255,255,0.6),inset_0_-2px_6px_rgba(0,110,125,0.4)] transition hover:brightness-105">
                  {groupCartCount > 0 ? `${groupCartCount} in cart - Select` : 'Select'}
                </button>
              ) : line ? (
                <button type="button" onClick={() => changeQuantity(single, -line.quantity)} className="glass-pill mt-2 flex w-full items-center justify-center gap-1.5 rounded-xl py-2 text-xs font-black text-emerald-700 transition hover:text-rose-600">
                  <Check size={14} /> Booked · Remove
                </button>
              ) : (
                <button type="button" onClick={() => handleGroupTap(group)} className="mt-2 w-full rounded-xl border-[0.5px] border-white/50 bg-gradient-to-b from-[#A8E9F1] to-[#14BCD1] py-2 text-xs font-black text-black shadow-[inset_0_1px_0_rgba(255,255,255,0.6),inset_0_-2px_6px_rgba(0,110,125,0.4)] transition hover:brightness-105">Book Appointment</button>
              )}
            </div>
          );
        })}
        {visibleGroups.length === 0 ? <p className="col-span-full py-10 text-center text-sm text-gray-400">No items in this category.</p> : null}
      </div>

      {shopId ? <TestimonialsSection shopId={shopId} /> : null}

      {variationPickerGroup ? (
        <VariationPickerSheet
          group={variationPickerGroup}
          inCart={(variation) => cart.has(cartKey(variation))}
          onApply={(selected) => {
            // The ticked options become the cart lines of this service.
            setCart((previous) => {
              const next = new Map(previous);
              variationPickerGroup.variations.forEach((v) => next.delete(cartKey(v)));
              selected.forEach((v) => next.set(cartKey(v), { product: v, quantity: 1 }));
              return next;
            });
            setVariationPickerGroup(null);
          }}
          onClose={() => setVariationPickerGroup(null)}
        />
      ) : null}

      {cartCount > 0 ? (
        <button
          type="button"
          onClick={() => setShowCart(true)}
          className="glass-dark fixed bottom-4 left-1/2 flex w-[92%] max-w-md -translate-x-1/2 items-center justify-between rounded-2xl px-5 py-4 transition hover:brightness-110"
        >
          <span className="flex items-center gap-2 text-sm font-black"><ShoppingCart size={18} /> {cartCount} item{cartCount === 1 ? '' : 's'}</span>
          <span className="text-sm font-black">{cartPriceHidden ? 'Checkout' : `${cs()}${formatter.format(cartTotal)} · Checkout`}</span>
        </button>
      ) : null}

      {showCart ? (
        <div className="glass-overlay fixed inset-0 z-30 flex items-end sm:items-center sm:justify-center">
          <div className="max-h-[90vh] w-full overflow-y-auto rounded-t-[28px] bg-white p-6 shadow-2xl ring-1 ring-black/5 sm:max-w-md sm:rounded-[28px]">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-lg font-black text-gray-900">Your Appointment</h2>
              <button type="button" onClick={() => setShowCart(false)}><X size={20} className="text-gray-400" /></button>
            </div>

            <div className="space-y-3">
              {cartLines.map((line) => (
                <div key={cartKey(line.product)} className="flex items-center justify-between rounded-xl bg-gray-50 p-3 ring-1 ring-gray-100">
                  <div>
                    <p className="text-sm font-black text-gray-900">{line.product.name}</p>
                    {line.product.priceHidden ? null : <p className="text-xs text-gray-400">{cs()}{formatter.format(line.product.price)}</p>}
                  </div>
                  <button type="button" onClick={() => changeQuantity(line.product, -line.quantity)} className="flex items-center gap-1 rounded-full bg-rose-50 px-3 py-1.5 text-xs font-black text-rose-600 transition hover:bg-rose-100">
                    <X size={13} /> Remove
                  </button>
                </div>
              ))}
            </div>

            {cartPriceHidden ? null : (
              <div className="mt-4 flex justify-between border-t border-gray-100 pt-4 text-sm font-black">
                <span>Total</span>
                <span>{cs()}{formatter.format(cartTotal)}</span>
              </div>
            )}

            {needsDoctorPick ? (
              <div className="mt-5 space-y-2">
                <p className="text-xs font-black uppercase tracking-[0.14em] text-gray-400">Choose your Dr for {cartService?.name}</p>
                <div className="space-y-1.5">
                  {serviceDrs.map((dr) => {
                    const selected = serviceDoctor === dr.name;
                    const today = inToday(dr, offToday, extraToday);
                    return (
                      <button
                        key={dr.name}
                        type="button"
                        onClick={() => {
                          setServiceDoctor(dr.name);
                          setAppointmentTime('');
                        }}
                        className={`flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-left transition ${selected ? 'border-[#00B0C7] bg-[#EBFAFC] ring-1 ring-[#00B0C7]' : 'border-gray-200 bg-gray-50 hover:bg-white'}`}
                      >
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-black text-gray-900">{dr.name}</span>
                          {dr.workAs ? <span className="block truncate text-[11px] font-bold text-[#007F90]">{firstWorkAsLine(dr.workAs)}</span> : null}
                          <span className="block truncate text-[11px] font-semibold text-gray-500">{describeSchedule(scheduleOf(dr)) || 'Every day'}</span>
                        </span>
                        <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-black ${today ? 'bg-emerald-100 text-emerald-700' : 'bg-gray-200 text-gray-500'}`}>
                          {today ? 'In today' : 'Off today'}
                        </span>
                      </button>
                    );
                  })}
                </div>
                {!serviceDoctor ? <p className="text-[11px] font-bold text-amber-700">Pick a Dr - the dates and times follow that Dr's availability.</p> : null}
              </div>
            ) : null}

            {doctorName ? (
              <div className="mt-5 space-y-2">
                <p className="text-xs font-black uppercase tracking-[0.14em] text-gray-400">Appointment Date</p>
                <input
                  type="date"
                  value={appointmentDate}
                  min={todayISO()}
                  onChange={(event) => {
                    setAppointmentDate(event.target.value || todayISO());
                    setAppointmentTime('');
                  }}
                  className="w-full rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-sm font-bold shadow-inner outline-none focus:border-[#009AAE]"
                />
                {leaveDays.length > 0 ? (
                  <p className="text-[11px] font-semibold text-amber-700">
                    {doctorName} is not available: {leaveDays.slice(0, 5).map((d) => {
                      const day = formatAppointmentDate(d.date).replace(/ \d{4}$/, '');
                      if (d.fullDay) return `${day} (full day)`;
                      const sorted = [...d.times].sort();
                      return `${day} (${formatSlot(sorted[0])} - ${formatSlot(sorted[sorted.length - 1])})`;
                    }).join(' · ')}
                  </p>
                ) : null}
                {extraDays.length > 0 ? (
                  <p className="text-[11px] font-semibold text-emerald-700">
                    {doctorName} is also available: {extraDays.slice(0, 5).map((d) => {
                      const day = `${WEEKDAY_SHORT[weekdayOfISO(d.date)]} ${formatAppointmentDate(d.date).replace(/ \d{4}$/, '')}`;
                      if (d.fullDay) return `${day} (full day)`;
                      const sorted = [...d.times].sort();
                      return `${day} (${formatSlot(sorted[0])} - ${formatSlot(sorted[sorted.length - 1])})`;
                    }).join(' · ')}
                  </p>
                ) : null}
                <p className="pt-1 text-xs font-black uppercase tracking-[0.14em] text-gray-400">Time Slot - {doctorName}</p>
                {scheduleText ? <p className="text-[11px] font-bold text-[#007F90]">{doctorName} is available: {scheduleText}</p> : null}
                {notWorkingDay ? (
                  <p className="rounded-xl border border-amber-300 bg-amber-50 px-3 py-3 text-xs font-bold text-amber-800">
                    {doctorName} doesn't work on {WEEKDAY_LONG[weekdayOfISO(appointmentDate)]}s. Please pick another date.
                  </p>
                ) : leaveDay ? (
                  <p className="rounded-xl border border-amber-300 bg-amber-50 px-3 py-3 text-xs font-bold text-amber-800">
                    {doctorName} is not available on {formatAppointmentDate(appointmentDate)}. Please pick another date.
                  </p>
                ) : (
                <div className="grid max-h-48 grid-cols-3 gap-1.5 overflow-y-auto pr-0.5 sm:grid-cols-4">
                  {timeSlots.filter((slot) => slotOpen(bookedSchedule, appointmentDate, slot, extraDay)).map((slot) => {
                    const onLeave = leaveSlots.has(slot);
                    const booked = bookedSlots.has(slot) || onLeave;
                    const past = isSlotInPast(appointmentDate, slot);
                    const selected = appointmentTime === slot;
                    return (
                      <button
                        key={slot}
                        type="button"
                        disabled={booked || past || slotsLoading}
                        onClick={() => setAppointmentTime(selected ? '' : slot)}
                        title={onLeave ? 'Not available' : booked ? 'Already booked' : past ? 'This time has passed' : formatSlot(slot)}
                        className={`rounded-lg border px-1 py-2 text-[11px] font-black transition ${
                          selected
                            ? 'border-[#009AAE] bg-gradient-to-b from-[#A8E9F1] to-[#14BCD1] text-black shadow'
                            : onLeave
                              ? 'cursor-not-allowed border-amber-200 bg-amber-50 text-amber-500'
                              : booked
                              ? 'cursor-not-allowed border-rose-200 bg-rose-50 text-rose-400 line-through'
                              : past
                                ? 'cursor-not-allowed border-gray-200 bg-gray-100 text-gray-300'
                                : 'border-gray-200 bg-gray-50 text-gray-700 hover:border-[#009AAE]'
                        }`}
                      >
                        {formatSlot(slot)}
                      </button>
                    );
                  })}
                </div>
                )}
                <div className="flex items-center justify-between text-[11px] font-semibold text-gray-500">
                  <span className="flex items-center gap-1">
                    <Clock size={12} />
                    {slotsLoading ? 'Checking free times...' : appointmentTime ? `Selected: ${formatSlot(appointmentTime)}` : 'Pick a free time'}
                  </span>
                  <span className="flex items-center gap-2">
                    <span className="flex items-center gap-1"><span className="inline-block h-2 w-2 rounded-sm bg-rose-300" />Booked</span>
                    <span className="flex items-center gap-1"><span className="inline-block h-2 w-2 rounded-sm bg-amber-300" />Not available</span>
                  </span>
                </div>
              </div>
            ) : null}

            <div className="mt-5 space-y-3">
              <input value={customerPhone} onChange={(e) => setCustomerPhone((e.target.value.trim().startsWith('+') ? '+' : '') + e.target.value.replace(/[^\d]/g, '').slice(0, 15))} placeholder="Phone number (e.g. 03001234567 or +971...)" inputMode="tel" maxLength={16} className="w-full rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-sm shadow-inner outline-none transition focus:border-[#009AAE]" />
              <div>
                <input
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                  readOnly={Boolean(knownName)}
                  // Number first - the name box opens once the number is complete.
                  disabled={customerPhone.replace(/\D/g, '').length < 10}
                  placeholder={customerPhone.replace(/\D/g, '').length < 10 ? 'Enter your phone number first' : 'Your name'}
                  className={`w-full rounded-xl border px-4 py-3 text-sm shadow-inner outline-none transition focus:border-[#009AAE] disabled:cursor-not-allowed disabled:opacity-60 ${knownName ? 'border-emerald-200 bg-emerald-50 font-bold text-emerald-800' : 'border-gray-200 bg-gray-50'}`}
                />
                {knownName ? (
                  <p className="mt-1.5 text-[11px] font-bold text-emerald-700">Welcome back! This number is saved with the clinic under this name. Not you? Use your own number.</p>
                ) : null}
              </div>
              {orderType === 'Delivery' ? (
                <div>
                  <input value={customerAddress} onChange={(e) => setCustomerAddress(e.target.value)} placeholder="Delivery address" className="w-full rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-sm shadow-inner outline-none transition focus:border-[#009AAE]" />
                  <p className="mt-1.5 flex items-center gap-1.5 text-[11px] font-bold text-amber-700">
                    <MapPin size={12} /> We'll ask to share your live location when you place the appointment - this is required for delivery so the rider can find you.
                  </p>
                </div>
              ) : null}

              {activeOrderWarning ? (
                <div className="rounded-xl bg-amber-50/80 p-3 text-xs font-bold text-amber-800 shadow-inner">
                  <div className="flex items-center gap-2">
                    <AlertCircle size={14} className="shrink-0" />
                    <span>
                      You already have an active appointment{activeOrderWarning.table ? ` at Table ${activeOrderWarning.table}` : ''} (#{activeOrderWarning.dailyOrderNumber}).
                      Please wait until it's completed before placing another.
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => navigate(`/order/${shopId}/status/${activeOrderWarning.id}`)}
                    className="mt-2 w-full rounded-lg bg-amber-800/10 py-2 text-xs font-black text-amber-900 transition hover:bg-amber-800/20"
                  >
                    Track that appointment
                  </button>
                </div>
              ) : null}


              <p className="text-[11px] font-semibold text-gray-500">Payment is made at the clinic.</p>

              <textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="Any special instructions..." className="w-full rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-sm shadow-inner outline-none transition focus:border-[#009AAE]" rows={2} />

              {placeError ? <p className="text-xs font-bold text-rose-600">{placeError}</p> : null}

              <button
                type="button"
                onClick={() => void handlePlaceOrder()}
                disabled={!canSubmit || placing || Boolean(activeOrderWarning)}
                className="w-full rounded-[20px] border-[0.5px] border-white/50 bg-gradient-to-b from-[#A8E9F1] to-[#14BCD1] py-4 text-sm font-black text-black shadow-[inset_0_1px_0_rgba(255,255,255,0.6),inset_0_-3px_8px_rgba(0,110,125,0.4)] transition hover:brightness-105 hover:scale-[1.01] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {placing ? (orderType === 'Delivery' ? 'Getting Your Location...' : 'Placing Appointment...') : cartPriceHidden ? 'Place Appointment' : `Place Appointment · ${cs()}${formatter.format(cartTotal)}`}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

// Patient testimonials (pictures / videos) the clinic adds on its
// Testimonials page - under the Drs & Services. Hidden when there are none.
function TestimonialsSection({ shopId }: { shopId: string }) {
  const [items, setItems] = useState<PublicTestimonial[]>([]);
  useEffect(() => {
    let cancelled = false;
    fetchPublicTestimonials(shopId)
      .then((list) => {
        if (!cancelled) setItems(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [shopId]);
  if (items.length === 0) return null;
  return (
    <section className="relative mt-12 overflow-hidden rounded-[32px] bg-gradient-to-b from-[#EBFAFC] via-white/70 to-white/40 px-4 py-10 shadow-[inset_0_1px_0_rgba(255,255,255,0.8)] ring-1 ring-white/70 sm:px-8">
      {/* soft background glow */}
      <div className="pointer-events-none absolute -top-24 left-1/2 h-48 w-[70%] -translate-x-1/2 rounded-full bg-[#14BCD1]/20 blur-3xl" />

      <div className="relative mx-auto max-w-2xl text-center">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-white/80 px-4 py-1.5 text-[11px] font-black uppercase tracking-[0.18em] text-[#007F90] shadow-sm ring-1 ring-[#A8E9F1]">
          <Heart size={12} className="fill-[#14BCD1] text-[#14BCD1]" /> Testimonials
        </span>
        <h2 className="mt-4 text-3xl font-black tracking-tight text-gray-900 sm:text-4xl">
          What Our <span className="bg-gradient-to-r from-[#00B0C7] to-[#007F90] bg-clip-text text-transparent">Patients Say</span>
        </h2>
        <div className="mt-3 flex items-center justify-center gap-1">
          {[0, 1, 2, 3, 4].map((i) => (
            <Star key={i} size={18} className="fill-amber-400 text-amber-400" />
          ))}
        </div>
        <p className="mt-3 text-sm font-semibold text-gray-500">Real smiles, real stories - see how our patients feel after their treatment.</p>
      </div>

      <div className="relative mt-8 flex flex-wrap justify-center gap-5">
        {items.map((item) => (
          <article
            key={item.id}
            className="group w-full overflow-hidden rounded-[26px] bg-white p-2 shadow-[0_10px_30px_-12px_rgba(0,127,144,0.35)] ring-1 ring-[#A8E9F1]/60 transition duration-300 hover:-translate-y-1 hover:shadow-[0_18px_40px_-14px_rgba(0,127,144,0.45)] sm:w-[calc(50%-10px)] lg:w-[calc(33.333%-14px)]"
          >
            <div className="relative aspect-video overflow-hidden rounded-[20px] bg-gray-100">
              <TestimonialMedia kind={item.kind} url={item.url} title={item.title} />
              {item.kind === 'image' ? <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/25 via-transparent to-transparent opacity-0 transition group-hover:opacity-100" /> : null}
            </div>
            <div className="flex items-start gap-3 px-3 pb-3 pt-4">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-b from-[#A8E9F1] to-[#14BCD1] text-white shadow-inner">
                <Quote size={16} className="fill-white" />
              </span>
              <div className="min-w-0">
                <p className="text-sm font-black leading-snug text-gray-800">{item.title || (item.kind === 'image' ? 'A happy smile from our clinic' : 'Patient video review')}</p>
                <div className="mt-1 flex items-center gap-0.5">
                  {[0, 1, 2, 3, 4].map((i) => (
                    <Star key={i} size={11} className="fill-amber-400 text-amber-400" />
                  ))}
                </div>
              </div>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}

// The Dr's / Service's "Note / extra details" (Manage Appointments) on its
// card - a "Details" heading and the text; long notes fold to 3 lines.
function CardDetails({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const value = text.trim();
  if (!value) return null;
  const long = value.length > 110;
  return (
    <div className="mt-2 rounded-xl bg-white/60 px-2.5 py-2 text-left ring-1 ring-[#A8E9F1]/60">
      <p className="text-[10px] font-black uppercase tracking-[0.14em] text-[#007F90]">Details</p>
      <p className={`mt-0.5 whitespace-pre-line text-[11px] font-semibold leading-snug text-gray-600 ${long && !open ? 'line-clamp-3' : ''}`}>{value}</p>
      {long ? (
        <button type="button" onClick={() => setOpen((v) => !v)} className="mt-0.5 text-[10px] font-black text-[#007F90] hover:underline">
          {open ? 'Show less' : 'Read more'}
        </button>
      ) : null}
    </div>
  );
}

// Right after booking online: a big, clear notice - the request is in, the
// receptionist confirms it and sends a WhatsApp message; if nothing comes
// in 5-10 minutes, call the clinic (numbers tap to call).
function ConfirmationNotice({ phones }: { phones: string }) {
  const numbers = phones
    .split(/[,/|;\n]+/)
    .map((n) => n.trim())
    .filter((n) => n.replace(/\D/g, '').length >= 7);
  return (
    <div className="mt-4 rounded-[22px] border-2 border-amber-300 bg-amber-50 px-5 py-5 text-left shadow-sm">
      <p className="flex items-center gap-2 text-xl font-black text-amber-900">
        <CheckCircle2 size={24} className="shrink-0 text-emerald-600" /> Your appointment request is received!
      </p>
      <p className="mt-3 text-base font-bold leading-snug text-gray-800">
        Our receptionist will <span className="text-emerald-700">confirm your appointment</span> and send you a{' '}
        <span className="rounded bg-[#25D366]/15 px-1 text-[#128C7E]">confirmation message on WhatsApp</span>.
      </p>
      <p className="mt-3 text-base font-bold leading-snug text-gray-800">
        If you do not get the WhatsApp confirmation within <span className="text-rose-600">5-10 minutes</span>, please call us:
      </p>
      {numbers.length ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {numbers.map((number) => (
            <a
              key={number}
              href={`tel:${number.replace(/[^\d+]/g, '')}`}
              className="inline-flex items-center gap-2 rounded-2xl bg-white px-4 py-2.5 text-base font-black text-gray-900 shadow ring-1 ring-amber-200 hover:bg-amber-100"
            >
              <Phone size={18} className="text-emerald-600" /> {number}
            </a>
          ))}
        </div>
      ) : (
        <p className="mt-2 text-sm font-bold text-gray-600">Please call the clinic.</p>
      )}
    </div>
  );
}

// "Work As" can be several lines with **bold** - cards show line 1, plain.
function firstWorkAsLine(text?: string) {
  return String(text || '').split('\n').map((l) => l.replace(/\*\*/g, '').replace(/^[•\-]\s*/, '').trim()).find(Boolean) || '';
}
