'use client';

import { useState, useEffect, useRef } from 'react';
import Link from 'next/link';
import { StateEngine } from '@/lib/services/StateEngine';

/* ── Animated Counter ────────────────────────────── */
function Counter({ to, suffix = '', prefix = '', duration = 2000 }: { to: number; suffix?: string; prefix?: string; duration?: number }) {
  const [val, setVal] = useState(0);
  const ref = useRef(false);
  useEffect(() => {
    if (ref.current) return;
    ref.current = true;

    /*
     * Honour "reduce motion": land on the number, do not run up to it.
     *
     * Counting from zero is decoration. For a reader who has asked their
     * system for less movement — often because motion makes them ill — it is
     * decoration that costs them, and the figure is the point either way.
     */
    if (
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ) {
      setVal(to);
      return;
    }

    const start = performance.now();
    const tick = (now: number) => {
      const p = Math.min((now - start) / duration, 1);
      const eased = 1 - Math.pow(1 - p, 3);
      setVal(Math.floor(eased * to));
      if (p < 1) requestAnimationFrame(tick);
    };
    const id = setTimeout(() => requestAnimationFrame(tick), 400);
    return () => clearTimeout(id);
  }, [to, duration]);
  return <>{prefix}{val.toLocaleString()}{suffix}</>;
}

/* ── Live Telemetry Card ─────────────────────────── */
/**
 * What the corridor is actually doing, from the corridor.
 *
 * The card this replaces was invented end to end: a consignment number that
 * belonged to nothing, a progress bar fixed at 58%, an arrival time of 14:30
 * that never changed, and a speed produced by `70 + Math.random() * 10`
 * ticking every 1.8 seconds to look like telemetry. It also printed a real
 * customer's name — Huaxin Building Materials — against a shipment that did
 * not exist. A visitor reads a panel like that as proof, and it proved
 * nothing.
 *
 * This asks public_pulse.php for counts. If the request fails, or every
 * figure is zero because nothing is running, the card does not appear at all:
 * an empty corridor is a fact, and dressing it up is how the last one started.
 */
type Pulse = {
  movingNow: number;
  atSiding: number;
  wagonsToday: number;
  lastDispatch: string | null;
  lastSiding: string | null;
};

function CorridorPulse() {
  const [pulse, setPulse] = useState<Pulse | null>(null);

  useEffect(() => {
    let alive = true;

    const load = async () => {
      try {
        const res = await fetch('/api/public_pulse.php', { headers: { Accept: 'application/json' } });
        if (!res.ok) return;
        const body = await res.json();
        if (alive && body?.data) setPulse(body.data as Pulse);
      } catch {
        /* The page is not worth breaking over a statistics strip. */
      }
    };

    load();
    // Slow on purpose. This is a figure on a marketing page, not a dashboard,
    // and every visitor sitting on it is a request against a shared host.
    const id = setInterval(load, 60_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  if (!pulse) return null;

  const nothingRunning =
    pulse.movingNow === 0 && pulse.atSiding === 0 && pulse.wagonsToday === 0;
  if (nothingRunning) return null;

  const figures = [
    { value: pulse.movingNow, label: pulse.movingNow === 1 ? 'train moving now' : 'trains moving now' },
    { value: pulse.atSiding, label: pulse.atSiding === 1 ? 'train at a siding' : 'trains at a siding' },
    { value: pulse.wagonsToday, label: 'wagons worked today' },
  ].filter((f) => f.value > 0);

  return (
    <div className="bg-white border border-slate-200 rounded-3xl p-6 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_18px_36px_-26px_rgba(15,23,42,0.4)]">
      <div className="flex items-center justify-between gap-3 mb-5">
        <div className="flex items-center gap-2.5">
          <span className="w-2.5 h-2.5 rounded-full bg-brand" />
          <span className="text-sm font-bold text-slate-900">On the corridor right now</span>
        </div>
        <span className="text-sm text-slate-500">live</span>
      </div>

      <div className="grid grid-cols-3 gap-4">
        {figures.map((f) => (
          <div key={f.label}>
            <div
              className="text-3xl font-extrabold text-brand-text tabular-nums"
              style={{ fontFamily: "'Outfit', sans-serif" }}
            >
              {f.value.toLocaleString()}
            </div>
            <div className="text-sm text-slate-600 mt-1 leading-snug">{f.label}</div>
          </div>
        ))}
      </div>

      {pulse.lastDispatch && pulse.lastSiding ? (
        <p className="text-sm text-slate-500 mt-5 pt-5 border-t border-slate-100">
          Last train out: <span className="font-semibold text-slate-700">{pulse.lastDispatch}</span> from{' '}
          <span className="font-semibold text-slate-700">{pulse.lastSiding}</span>
        </p>
      ) : null}
    </div>
  );
}

/* ── Main Landing Page ───────────────────────────── */
export default function BuenoLogisticsHomePage() {
  const [requestModal, setRequestModal] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [provisionResult, setProvisionResult] = useState<any | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [form, setForm] = useState({
    companyName: '',
    product: 'CEMENT',
    contactName: '',
    email: '',
    phone: '',
    volume: '500 - 1,000 Metric Tonnes (T)',
    trackGauge: 'STANDARD_GAUGE',
    route: 'PAPA → MONI (Papalanto to Moniya - Standard Gauge)',
    notes: '',
  });

  /**
   * Send a freight enquiry.
   *
   * This used to provision a live CUSTOMER account with a hardcoded PIN of
   * 1111 and display it on screen. Combined with a login that accepted 1111
   * for any account, filling in this public form granted an immediate working
   * login to the platform. It now records an enquiry and nothing else;
   * accounts are provisioned deliberately by staff.
   */
  const handleSubmitRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.companyName.trim() || !form.email.trim()) return;

    setSubmitting(true);
    setSubmitError('');

    try {
      const res = await fetch('/api/client_requests.php', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'submit',
          companyName: form.companyName,
          industry: form.product,
          contactName: form.contactName || form.companyName + ' Logistics Desk',
          email: form.email,
          phone: form.phone,
          volume: form.volume,
          route: form.route,
        }),
      });

      const payload = await res.json().catch(() => null);

      if (res.status === 429) {
        setSubmitError('Too many enquiries from this connection. Please try again later.');
        return;
      }
      if (!res.ok) {
        setSubmitError((payload && payload.message) || 'Could not send your enquiry. Please try again.');
        return;
      }

      setProvisionResult({ reqId: (payload && payload.id) || '', request: { ...form } });
      setSubmitted(true);
    } catch {
      setSubmitError('Cannot reach the server. Please check your connection and try again.');
    } finally {
      setSubmitting(false);
    }
  };

  /*
    Three steps, in the customer's words.

    This used to be seven steps written from the inside of the system —
    "Deal Registered", "Wagon Allocation", "Manifest Cleared". That is the
    operational flow our own staff work to, and it belongs in the portal,
    not on the page where somebody is deciding whether to call us. What a
    prospective customer needs to know is what happens after they write in.
  */
  const steps = [
    {
      n: '1',
      title: 'Send us your enquiry',
      desc: 'Our commercial desk reviews your corridor, volume and cargo type.',
      bg: 'bg-navy-50',
      border: 'border-navy-100',
      chip: 'bg-navy',
    },
    {
      n: '2',
      title: 'We agree a rate',
      desc: 'We contact you to agree a freight rate for the corridor and the tonnage.',
      bg: 'bg-amber-50',
      border: 'border-amber-200',
      chip: 'bg-amber-500',
    },
    {
      n: '3',
      title: 'You get your portal',
      desc: 'Once terms are agreed we set up your account and send your sign-in details securely.',
      bg: 'bg-brand-50',
      border: 'border-brand-100',
      chip: 'bg-brand',
    },
  ];

  const partners = [
    'HUAXIN BUILDING MATERIALS NIG PLC (HBM)',
    'APMT (APM Terminals)',
    'MAERSKLINES',
    'DHL Global Forwarding',
    'BAT (British American Tobacco)',
    'DASCO Industries',
  ];

  return (
    <div className="min-h-screen bg-white text-slate-900" style={{ fontFamily: "'Inter', sans-serif" }}>

      {/* ─── STICKY NAVIGATION ─────────────────────── */}
      <nav className="sticky top-0 z-50 bg-white/95 backdrop-blur border-b border-slate-100 shadow-sm">
        <div className="max-w-7xl mx-auto px-6 lg:px-10 py-3.5 flex items-center justify-between">
          <Link href="/" className="flex items-center gap-3">
            <img src="/bueno_logo.png" alt="Bueno Logistics Limited" className="h-10 sm:h-12 object-contain" />
          </Link>

          {/*
            Plain words, at a size a person can read. "Rail Corridors" used to
            point at #corridors, which this page has never had — the link did
            nothing. Every anchor here now lands on a section that exists.
          */}
          <div className="hidden md:flex items-center gap-8 text-base font-semibold text-slate-700">
            <a href="#how" className="hover:text-brand-text transition-colors">How it works</a>
            <a href="#corridor" className="hover:text-brand-text transition-colors">Why rail</a>
            <Link href="/tracking" className="hover:text-brand-text transition-colors">Track a consignment</Link>
          </div>

          <div className="flex items-center gap-3">
            <button
              onClick={() => setRequestModal(true)}
              className="bg-slate-100 hover:bg-slate-200 text-slate-800 text-sm font-bold px-5 py-3 rounded-xl border border-slate-200 transition-all"
            >
              Request Freight Account
            </button>
            <Link href="/auth/login" className="bg-brand hover:bg-brand-dark text-white text-sm font-black px-6 py-3 rounded-xl transition-all shadow-sm">
              Sign In to Freight OS →
            </Link>
          </div>
        </div>
      </nav>

      {/* Target for the layout's "Skip to main content" link. */}
      <main id="main-content">

      {/* ─── HERO ──────────────────────────────────── */}
      <section className="relative pt-16 pb-24 px-6 lg:px-10 overflow-hidden bg-gradient-to-b from-slate-50 via-white to-white">
        <div className="max-w-7xl mx-auto grid lg:grid-cols-12 gap-12 items-center">
          <div className="lg:col-span-7 space-y-8">
            {/*
              The dot no longer pulses. A thing that blinks forever reads as
              an alert that nobody is dealing with, and this is a label.
            */}
            <div className="inline-flex items-center gap-2.5 px-4 py-2 rounded-full border border-brand-200 text-brand-text text-sm font-bold bg-[linear-gradient(180deg,#F4FCEE_0%,#E8F7DD_100%)] shadow-[inset_0_1px_0_rgba(255,255,255,0.8)]">
              <span className="w-2 h-2 rounded-full bg-brand" />
              Nigerian rail freight · Lagos to Ibadan
            </div>

            {/*
              Says what we do and what the customer gets, in words anybody
              uses. "Heavy Rail Freight Tracking & Logistics" names a
              category; it does not tell a cement buyer why to call.
            */}
            <h1 className="text-4xl sm:text-5xl lg:text-6xl font-extrabold text-slate-900 leading-[1.06] tracking-tight" style={{ fontFamily: "'Outfit', sans-serif" }}>
              Move it by rail. <br />
              <span className="text-brand-text">
                Know where it is.
              </span>
            </h1>

            <p className="text-slate-600 text-lg sm:text-xl max-w-xl font-normal leading-relaxed">
              We haul cement, grain and bulk cargo across Nigeria&rsquo;s rail corridors. Every wagon is
              sealed, weighed and timed at the siding &mdash; and you can see where your train is, the
              whole way.
            </p>

            <div className="flex flex-wrap items-center gap-4 pt-2">
              <button onClick={() => setRequestModal(true)} className="btn-brand text-base">
                Request Freight Account →
              </button>
              {/*
                The second button was a second way to sign in, three inches
                below the one in the navigation bar. A visitor who is not a
                customer yet has nothing to sign in to; what they want is to
                see where a consignment is.
              */}
              <Link href="/tracking" className="btn-ink text-base">
                Track a Consignment
              </Link>
            </div>

            {/*
              The counters stay: they are the one piece of motion that earns
              its place, and a page with nothing alive on it reads as dead.
              Only the captions grow — they were 12px describing the numbers
              that carry the whole claim.
            */}
            <div className="grid grid-cols-3 gap-6 pt-6 border-t border-slate-100">
              <div>
                <div className="text-2xl sm:text-3xl font-extrabold text-slate-900" style={{ fontFamily: "'Outfit', sans-serif" }}>
                  <Counter to={46} />
                </div>
                <div className="text-sm font-medium text-slate-500 mt-1">wagons in the fleet</div>
              </div>
              <div>
                <div className="text-2xl sm:text-3xl font-extrabold text-slate-900" style={{ fontFamily: "'Outfit', sans-serif" }}>
                  <Counter to={1380} suffix=" MT" />
                </div>
                <div className="text-sm font-medium text-slate-500 mt-1">carried by one train</div>
              </div>
              <div>
                <div className="text-2xl sm:text-3xl font-extrabold text-brand-text" style={{ fontFamily: "'Outfit', sans-serif" }}>
                  <Counter to={99} suffix=".4%" />
                </div>
                <div className="text-sm font-medium text-slate-500 mt-1">arrives undamaged</div>
              </div>
            </div>
          </div>

          {/*
            The photograph leads, and the telemetry follows it.

            It was buried further down the page inside a near-black card with
            a gradient washed over it, which dimmed the one asset here that
            cannot be fabricated: a real officer, a real manifest, real
            pallets on a real wagon, a real locomotive behind. Nothing written
            on this page proves the operation the way one frame of it does, so
            it goes where a visitor looks first — and the live corridor sits
            underneath as the evidence that the tracking is real too.
          */}
          {/*
            The photo was a fixed 420px tall while the column beside it ran
            shorter, so the two sides of the hero ended on different lines.
            It is now sized as a proportion of its own width, which keeps the
            crop honest at every screen size and lets the pair finish level.
          */}
          <div className="lg:col-span-5 space-y-4">
            <div className="relative rounded-3xl overflow-hidden border border-slate-200 shadow-[0_2px_4px_rgba(15,23,42,0.06),0_30px_60px_-28px_rgba(15,23,42,0.55)]">
              <img
                src="/nigerian_cargo_officer.jpg"
                alt="A Bueno cargo officer in NRC hi-vis and hard hat holding a manifest tablet beside a flat wagon loaded with pallets of Dangote cement, with an NRC locomotive and container gantries behind him"
                className="block w-full aspect-[4/3] object-cover"
                style={{ objectPosition: 'center 30%' }}
              />
              {/*
                The caption here used to read "Ade Bello · Cargo officer ·
                Papalanto terminal" beside a green "On site" badge. There is
                no Ade Bello. It was a caption invented to make a stock-looking
                frame feel staffed, on a public page, next to a panel of
                equally invented telemetry. What the photograph shows is true
                on its own; it does not need a name attached to it.
              */}
              <div className="absolute inset-x-0 bottom-0 pt-11 pb-5 px-5 bg-[linear-gradient(to_top,rgba(15,23,42,0.92)_0%,rgba(15,23,42,0.62)_55%,rgba(15,23,42,0)_100%)]">
                <div className="text-base font-semibold text-white">
                  Loading bagged cement at the siding
                </div>
                <div className="text-sm text-slate-300 mt-0.5">
                  Every wagon sealed, weighed and timed before it moves
                </div>
              </div>
            </div>

            <CorridorPulse />
          </div>
        </div>
      </section>

      {/* ─── CLIENTS ────────────────────────────────── */}
      {/*
        The customers we already haul for. This was white-on-black, with the
        line above it set at 10px — the one part of the page that is pure
        reassurance, printed too small to reassure anybody. Same names, at a
        size that reads, on the faintest tint of the brand green so the strip
        reads as part of the page rather than a grey shelf laid across it.
        The footer closes on the same tint.
      */}
      <section className="py-14 bg-brand-50 border-y border-brand-100 overflow-hidden">
        <div className="max-w-7xl mx-auto px-6 lg:px-10">
          {/*
            slate-600 rather than slate-500 here and in the footer. On the
            green tint slate-500 measures 4.1:1, under the 4.5:1 floor for
            body text; slate-600 clears it at 7.0:1. These lines are read on
            a phone, outdoors, by people this page was widened for.
          */}
          <p className="text-base text-center text-slate-600 mb-8">
            We already haul for
          </p>
        </div>

        {/*
          A moving strip, because a static row of six names reads as a list
          and a moving one reads as a working account. The track holds the
          names twice end to end and slides exactly half its width, so the
          loop closes with no gap and no jump.

          Each name sits in a card rather than running as bare text: when the
          real logo files arrive, the card is the slot they drop into and
          nothing else on the page has to change. The marquee stops on hover
          so a name can actually be read, and stops outright for anyone who
          has asked their system for less motion.
        */}
        <div className="relative select-none" aria-label="Clients we already haul for">
          <div className="flex w-max animate-marquee gap-4 px-4 hover:[animation-play-state:paused] motion-reduce:w-full motion-reduce:flex-wrap motion-reduce:justify-center">
            {[...partners, ...partners].map((p, i) => {
              // The second copy exists only to close the loop. It is hidden
              // from screen readers always, and from everyone when the
              // animation is off — otherwise standing still would simply show
              // every client twice.
              const isDuplicate = i >= partners.length;
              return (
                <span
                  key={`${p}-${i}`}
                  aria-hidden={isDuplicate}
                  className={`shrink-0 flex items-center justify-center rounded-2xl bg-white border border-slate-200 px-7 py-5 text-base font-bold text-slate-700 shadow-[0_1px_2px_rgba(15,23,42,0.04)]${
                    isDuplicate ? ' motion-reduce:hidden' : ''
                  }`}
                >
                  {p}
                </span>
              );
            })}
          </div>

          {/*
            Soften both ends so names enter and leave rather than being cut.
            These must start from whatever colour the section is sitting on —
            a fade to the wrong white leaves a visible seam at each edge.
          */}
          <div className="pointer-events-none absolute inset-y-0 left-0 w-16 bg-gradient-to-r from-brand-50 to-transparent" />
          <div className="pointer-events-none absolute inset-y-0 right-0 w-16 bg-gradient-to-l from-brand-50 to-transparent" />
        </div>
      </section>

      {/* ─── HOW IT WORKS ────────────────────────────── */}
      <section id="how" className="py-24 px-6 lg:px-10 bg-white">
        <div className="max-w-7xl mx-auto">
          <h2
            className="text-3xl sm:text-4xl font-extrabold text-slate-900 tracking-tight"
            style={{ fontFamily: "'Outfit', sans-serif" }}
          >
            How it works
          </h2>
          <p className="mt-3 text-lg text-slate-600">
            Three steps, and a person at every one of them.
          </p>

          {/*
            Colour carries the sequence.

            These were three identical white cards with a pale green numeral,
            which made the one part of the page that is a journey look like a
            list of equal things. Each step now has its own tint, warming from
            the first enquiry through to the portal going live, so the eye
            moves left to right without reading a word. Every pairing here is
            a dark ink on a pale ground, which keeps it legible on a phone in
            daylight — the colour is the signal, not the contrast.
          */}
          <div className="grid sm:grid-cols-3 gap-5 mt-10">
            {steps.map(s => (
              <div
                key={s.n}
                className={`rounded-[20px] p-7 border ${s.border} ${s.bg} shadow-[0_1px_2px_rgba(15,23,42,0.04),0_14px_28px_-22px_rgba(15,23,42,0.35)]`}
              >
                <span
                  className={`flex items-center justify-center w-12 h-12 rounded-[14px] ${s.chip} text-white text-xl font-extrabold shadow-sm`}
                  style={{ fontFamily: "'Outfit', sans-serif" }}
                >
                  {s.n}
                </span>
                <h3 className="mt-5 text-xl font-bold text-slate-900" style={{ fontFamily: "'Outfit', sans-serif" }}>
                  {s.title}
                </h3>
                <p className="mt-2 text-base text-slate-700 leading-relaxed">{s.desc}</p>
              </div>
            ))}
          </div>

          <p className="mt-5 text-[15px] text-slate-500">
            Accounts are created by our team rather than issued automatically, so yours is set up
            against a real agreement.
          </p>
        </div>
      </section>

      {/* ─── WHY RAIL ───────────────────────────────── */}
      <section id="corridor" className="py-20 px-6 lg:px-10 bg-white">
        <div className="max-w-7xl mx-auto grid lg:grid-cols-12 gap-12 items-center rounded-[24px] border border-brand-100 bg-gradient-to-b from-white to-brand-50 p-10 sm:p-11 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_22px_44px_-32px_rgba(47,107,24,0.35)]">

          {/*
            The offer, in one sentence a person can repeat to their boss.
            This was white text on slate-900 under a shouted mono caps label.
            Same claim, same numbers, said once and said plainly.
          */}
          <div className="lg:col-span-7 space-y-6">
            <h2
              className="text-3xl sm:text-4xl font-extrabold text-slate-900 leading-[1.15] tracking-tight"
              style={{ fontFamily: "'Outfit', sans-serif" }}
            >
              One train takes <span className="text-brand-text">twenty-three lorries</span> off the road.
            </h2>

            <p className="text-slate-600 text-lg leading-relaxed max-w-[46ch]">
              A full consist carries 27,600 bags in one sealed movement. No transhipment, no
              pilferage at a lorry park, and a rate that does not move with the diesel price.
            </p>

            <div className="flex flex-wrap items-center gap-4 pt-1">
              <button onClick={() => setRequestModal(true)} className="btn-brand text-base">
                Price your corridor →
              </button>
              <a href="tel:+2348030000002" className="btn-ink text-base">
                Call the desk: +234 803 000 0002
              </a>
            </div>
          </div>

          {/*
            What a full consist actually is.

            The photograph that used to sit here has moved to the hero, where
            it is seen rather than scrolled past, and showing it twice would
            make neither count. What belongs here is the arithmetic of the
            offer, which is what someone this far down the page is weighing.
          */}
          <div className="lg:col-span-5">
            <div className="bg-white border border-slate-200 rounded-3xl px-6 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_18px_36px_-26px_rgba(15,23,42,0.4)]">
              <div className="flex items-baseline justify-between gap-4 py-5 border-b border-slate-100">
                <span className="text-base text-slate-600">Wagons per consist</span>
                <span className="text-lg font-bold text-slate-900 font-mono tabular-nums">23</span>
              </div>
              <div className="flex items-baseline justify-between gap-4 py-5 border-b border-slate-100">
                <span className="text-base text-slate-600">Cargo per train</span>
                <span className="text-lg font-bold text-slate-900 font-mono tabular-nums">27,600 bags</span>
              </div>
              <div className="flex items-baseline justify-between gap-4 py-5 border-b border-slate-100">
                <span className="text-base text-slate-600">Tonnage per train</span>
                <span className="text-lg font-bold text-slate-900 font-mono tabular-nums">1,380 MT</span>
              </div>
              <div className="flex items-baseline justify-between gap-4 py-5">
                <span className="text-base text-slate-600">Lorries replaced</span>
                <span className="text-lg font-bold text-brand-text font-mono tabular-nums">23</span>
              </div>
            </div>

            <p className="text-sm text-slate-500 mt-3 px-1">
              One sealed movement on the Nigerian Railway Corporation corridor. No transhipment,
              and no diesel bill that moves with the market.
            </p>
          </div>

        </div>
      </section>

      {/* ─── CLOSING ────────────────────────────────── */}
      <section id="start" className="px-6 lg:px-10 pt-4 pb-24 text-center">
        <div className="max-w-7xl mx-auto">
          <h2
            className="text-3xl sm:text-4xl font-extrabold text-slate-900 tracking-tight"
            style={{ fontFamily: "'Outfit', sans-serif" }}
          >
            Tell us what you&rsquo;re moving.
          </h2>
          <p className="mt-4 mx-auto max-w-[46ch] text-lg text-slate-600 leading-relaxed">
            Send the corridor and the tonnage. Our commercial desk comes back the same working day.
          </p>
          <div className="flex flex-wrap gap-4 justify-center mt-8">
            <button onClick={() => setRequestModal(true)} className="btn-brand text-base">
              Request Freight Account →
            </button>
            <Link href="/tracking" className="btn-ink text-base">
              Track a Consignment
            </Link>
          </div>
        </div>
      </section>

      </main>

      {/*
        The footer was slate-950 — the last thing on a page that is otherwise
        white, and the third black band on it. Same links, same company line,
        now on the faintest tint of the brand green, with nothing set below
        14px.

        brand-50 is #F1F9EC: enough to close the page on a colour rather than
        on nothing, and pale enough that slate-600 body text still clears
        contrast against it. The client strip uses the same tint, so the page
        opens and closes on the same note.
      */}
      <footer className="bg-brand-50 py-14 px-6 lg:px-10 border-t border-brand-100">
        <div className="max-w-7xl mx-auto flex flex-wrap justify-between gap-10">
          <div className="space-y-4 max-w-sm">
            <img src="/bueno_logo.png" alt="Bueno Logistics Limited" className="h-12 object-contain" />
            <p className="text-base text-slate-600 leading-relaxed">
              Bueno Logistics Limited — heavy rail freight across Nigeria&rsquo;s corridors.
            </p>
          </div>
          <div className="flex gap-12 text-base text-slate-600">
            <div>
              <p className="text-slate-900 font-bold mb-3">Portals</p>
              <ul className="space-y-2">
                <li><Link href="/auth/login" className="hover:text-brand-text">Staff Sign In</Link></li>
                <li><Link href="/tracking" className="hover:text-brand-text">Consignment Tracking</Link></li>
              </ul>
            </div>
            <div>
              <p className="text-slate-900 font-bold mb-3">Company</p>
              <p>Bueno Logistics Limited</p>
              <p className="text-slate-600 mt-1">Lagos · Abeokuta · Ibadan</p>
            </div>
          </div>
        </div>
        <div className="max-w-7xl mx-auto mt-10 pt-7 border-t border-brand-100 text-center text-[15px] text-slate-600">
          &copy; {new Date().getFullYear()} Bueno Logistics Limited. All rights reserved.
        </div>
      </footer>

      {/* ─── PUBLIC SERVICE REQUEST MODAL ───────────── */}
      {requestModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl max-w-lg w-full p-6 sm:p-8 space-y-5 my-8 relative animate-fadeIn">
            <button
              onClick={() => setRequestModal(false)}
              className="absolute right-6 top-6 text-slate-400 hover:text-slate-900 font-bold text-sm"
            >
              × Close
            </button>

            <div>
              <span className="text-sm font-mono font-extrabold text-brand uppercase tracking-widest block">
                Industrial Client Onboarding · Official Form
              </span>
              <h2 className="text-xl sm:text-2xl font-black text-slate-900 mt-1" style={{ fontFamily: "'Outfit', sans-serif" }}>
                CONSIGNMENT NOTE (Request for Freight Services)
              </h2>
              <p className="text-sm text-slate-500 mt-1">
                Submit your freight corridor requirements directly to the Bueno Logistics Command Center.
              </p>
            </div>

            {submitted && provisionResult ? (
              <div className="space-y-5 text-left font-sans">
                <div className="bg-emerald-50 border border-emerald-200 text-emerald-900 p-5 rounded-2xl space-y-3">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 bg-brand text-white rounded-full flex items-center justify-center shadow-sm">
                      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M5 13l4 4L19 7" />
                      </svg>
                    </div>
                    <div>
                      {provisionResult.reqId ? (
                        <span className="text-sm font-mono font-black text-emerald-800 uppercase">
                          Reference: {provisionResult.reqId}
                        </span>
                      ) : null}
                      <h3 className="text-base font-black text-slate-900">Enquiry received</h3>
                    </div>
                  </div>
                  <p className="text-sm text-slate-600 leading-relaxed">
                    Thank you. Your freight enquiry for <b>{provisionResult.request.companyName}</b> has
                    reached our commercial desk.
                  </p>
                </div>

                <div className="bg-slate-50 border border-slate-200 p-5 rounded-2xl space-y-3">
                  <h4 className="text-sm font-black text-slate-900 uppercase tracking-wide">What happens next</h4>
                  <ol className="space-y-2.5 text-sm text-slate-600">
                    <li className="flex gap-2.5">
                      <span className="font-mono font-black text-brand shrink-0">1.</span>
                      <span>Our commercial desk reviews your corridor, volume and cargo type.</span>
                    </li>
                    <li className="flex gap-2.5">
                      <span className="font-mono font-black text-brand shrink-0">2.</span>
                      <span>
                        We contact you on <b className="font-mono">{provisionResult.request.email}</b> to
                        agree a freight rate.
                      </span>
                    </li>
                    <li className="flex gap-2.5">
                      <span className="font-mono font-black text-brand shrink-0">3.</span>
                      <span>
                        Once terms are agreed we provision your consignee portal account and send your
                        sign-in details securely.
                      </span>
                    </li>
                  </ol>
                  <p className="text-sm text-slate-500 pt-1 border-t border-slate-200">
                    Portal accounts are created by our team rather than issued automatically, so your
                    commercial data stays reachable only by people you have been introduced to.
                  </p>
                </div>

                <div className="space-y-2 pt-1">
                  <button
                    onClick={() => {
                      setSubmitted(false);
                      setRequestModal(false);
                      setProvisionResult(null);
                    }}
                    className="w-full bg-slate-900 hover:bg-slate-800 text-white font-extrabold text-sm py-3.5 rounded-xl shadow-lg transition-all cursor-pointer"
                  >
                    Close
                  </button>
                </div>
              </div>
            ) : (
              <form onSubmit={handleSubmitRequest} className="space-y-4 text-sm font-semibold">
                <div>
                  <label className="block text-sm font-extrabold uppercase tracking-widest text-slate-400 mb-1" htmlFor="page-company-name-1">
                    Company Name *
                  </label>
                  <input id="page-company-name-1"
                    required
                    value={form.companyName}
                    onChange={(e) => setForm({ ...form, companyName: e.target.value })}
                    placeholder="e.g. HUAXIN BUILDING MATERIALS NIG PLC (HBM), APMT, MAERSKLINES..."
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-4 py-3 text-sm font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-brand focus:bg-white"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-sm font-extrabold uppercase tracking-widest text-slate-400 mb-1" htmlFor="page-product-2">
                      PRODUCT *
                    </label>
                    <select id="page-product-2"
                      value={form.product}
                      onChange={(e) => setForm({ ...form, product: e.target.value })}
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-3 text-sm font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-brand"
                    >
                      <option value="CEMENT">CEMENT</option>
                      <option value="GYPSUM">GYPSUM</option>
                      <option value="CONTAINERS-IMPORT">CONTAINERS-IMPORT</option>
                      <option value="CONTAINERS-EXPORT">CONTAINERS-EXPORT</option>
                      <option value="WIRE COILS">WIRE COILS</option>
                      <option value="PIPES">PIPES</option>
                      <option value="GAS CYLINDERS">GAS CYLINDERS</option>
                      <option value="OTHERS">OTHERS</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-sm font-extrabold uppercase tracking-widest text-slate-400 mb-1" htmlFor="page-contact-person-name-3">
                      Contact Person Name *
                    </label>
                    <input id="page-contact-person-name-3"
                      required
                      value={form.contactName}
                      onChange={(e) => setForm({ ...form, contactName: e.target.value })}
                      placeholder="e.g. Engr. Clement Lawson"
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-3 text-sm font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-brand"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-sm font-extrabold uppercase tracking-widest text-slate-400 mb-1" htmlFor="page-official-business-email-4">
                      Official Business Email *
                    </label>
                    <input id="page-official-business-email-4"
                      type="email"
                      required
                      value={form.email}
                      onChange={(e) => setForm({ ...form, email: e.target.value })}
                      placeholder="logistics@hbm.ng"
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-3 text-sm font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-brand"
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-extrabold uppercase tracking-widest text-slate-400 mb-1" htmlFor="page-phone-contact-number-5">
                      Phone / Contact Number *
                    </label>
                    <input id="page-phone-contact-number-5"
                      type="text"
                      required
                      value={form.phone}
                      onChange={(e) => setForm({ ...form, phone: e.target.value })}
                      placeholder="08031234567"
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-3 text-sm font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-brand"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-sm font-extrabold uppercase tracking-widest text-slate-400 mb-1" htmlFor="page-est-volume-tonnage-tonnes-6">
                      Est. Volume (Tonnage - Tonnes) *
                    </label>
                    <select id="page-est-volume-tonnage-tonnes-6"
                      value={form.volume}
                      onChange={(e) => setForm({ ...form, volume: e.target.value })}
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-3 text-sm font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-brand"
                    >
                      <option value="100 - 500 Metric Tonnes (T)">100 – 500 Metric Tonnes (T)</option>
                      <option value="500 - 1,000 Metric Tonnes (T)">500 – 1,000 Metric Tonnes (T)</option>
                      <option value="1,000 - 5,000 Metric Tonnes (T)">1,000 – 5,000 Metric Tonnes (T)</option>
                      <option value="5,000+ Metric Tonnes (T)">5,000+ Metric Tonnes (Full Train)</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-sm font-extrabold uppercase tracking-widest text-slate-400 mb-1" htmlFor="page-track-gauge-corridor-7">
                      Track Gauge Corridor *
                    </label>
                    <select id="page-track-gauge-corridor-7"
                      value={form.route}
                      onChange={(e) => setForm({ ...form, route: e.target.value })}
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-3 text-sm font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-brand"
                    >
                      <option value="PAPA → MONI (Papalanto to Moniya - Standard Gauge)">Papalanto → Moniya (Standard Gauge)</option>
                      <option value="MONI → APMT (Moniya to APMT Exports - Standard Gauge)">Moniya → APMT Exports (Standard Gauge)</option>
                      <option value="APMT → MONI (APMT to Moniya Imports - Standard Gauge)">APMT → Moniya Imports (Standard Gauge)</option>
                      <option value="ENL → PAPA (Gypsum ENL to Papalanto - Standard Gauge)">ENL → Papalanto Gypsum (Standard Gauge)</option>
                      <option value="EWK → DGB (Ewekoro to Dugbe Ibadan - Narrow Gauge)">Ewekoro → Dugbe Ibadan (Narrow Gauge)</option>
                      <option value="EWK → OSB (Ewekoro to Oshogbo - Narrow Gauge)">Ewekoro → Oshogbo (Narrow Gauge)</option>
                      <option value="EWK → ILR (Ewekoro to Ilorin - Narrow Gauge)">Ewekoro → Ilorin (Narrow Gauge)</option>
                      <option value="IDD → APMT (Iddo to APMT Containers - Narrow Gauge)">Iddo → APMT Containers (Narrow Gauge)</option>
                    </select>
                  </div>
                </div>

                <div>
                  <label className="block text-sm font-extrabold uppercase tracking-widest text-slate-400 mb-1" htmlFor="page-special-cargo-operational-notes-8">
                    Special Cargo / Operational Notes
                  </label>
                  <textarea id="page-special-cargo-operational-notes-8"
                    rows={2}
                    value={form.notes}
                    onChange={(e) => setForm({ ...form, notes: e.target.value })}
                    placeholder="Provide any specific loading bay or siding requirements..."
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-4 py-2.5 text-sm font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-brand"
                  />
                </div>

                {submitError ? (
                  <div className="bg-rose-50 border border-rose-200 text-rose-800 px-4 py-3 rounded-2xl text-sm font-semibold">
                    {submitError}
                  </div>
                ) : null}

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full bg-brand hover:bg-brand-dark disabled:opacity-50 disabled:cursor-not-allowed text-white font-extrabold text-sm py-3.5 rounded-xl shadow-md transition-all mt-1 cursor-pointer flex items-center justify-center gap-2"
                >
                  {submitting ? (
                    <>
                      <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                      <span>Sending…</span>
                    </>
                  ) : (
                    <span>Submit Freight Requisition →</span>
                  )}
                </button>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
