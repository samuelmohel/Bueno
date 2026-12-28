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
function TelemetryCard() {
  const [speed, setSpeed] = useState(74);
  useEffect(() => {
    const id = setInterval(() => setSpeed(70 + Math.floor(Math.random() * 10)), 1800);
    return () => clearInterval(id);
  }, []);

  return (
    /*
     * Light, not near-black, and legible.
     *
     * This card carried four accent colours — emerald, amber, purple and
     * slate — with every label at ten pixels. Four colours that each mean
     * nothing in particular leave the reader nothing to follow, and a
     * visitor deciding whether to trust us with a train should not have to
     * squint. One accent now, the brand green, used only for the thing that
     * is live.
     */
    <div className="bg-white border border-slate-200 rounded-3xl p-6 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_18px_36px_-26px_rgba(15,23,42,0.4)]">
      <div className="flex items-center justify-between gap-3 mb-5">
        <div className="flex items-center gap-2.5">
          <span className="w-2.5 h-2.5 rounded-full bg-brand" />
          <span className="text-sm font-bold text-slate-900">Live on the corridor</span>
        </div>
        <span className="text-sm text-slate-500">updates every 4s</span>
      </div>

      <div className="mb-5">
        <div className="font-mono text-lg font-bold text-slate-900">BU-TRK-8839</div>
        <div className="text-sm text-slate-600 mt-0.5">
          Huaxin Building Materials · 1,600 bags
        </div>
      </div>

      <div className="flex items-center gap-3">
        <span className="font-mono text-sm text-slate-600 w-[72px] shrink-0">EWEKORO</span>
        <div className="flex-1 h-1.5 bg-slate-200 rounded-full relative">
          <div className="absolute inset-y-0 left-0 bg-brand rounded-full" style={{ width: '58%' }} />
          <span
            className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3.5 h-3.5 rounded-full bg-white border-[3px] border-brand"
            style={{ left: '58%' }}
          />
        </div>
        <span className="font-mono text-sm text-slate-600 w-[58px] shrink-0 text-right">MONIYA</span>
      </div>

      <div className="grid grid-cols-3 gap-3 mt-5 pt-5 border-t border-slate-100">
        <div>
          <div className="text-sm text-slate-500">Status</div>
          <div className="text-sm font-bold text-brand-text mt-0.5">In transit</div>
        </div>
        <div>
          <div className="text-sm text-slate-500">Speed</div>
          {/* The one thing that moves, because it is the one thing that is live. */}
          <div className="text-sm font-bold text-slate-900 mt-0.5 font-mono tabular-nums">{speed} km/h</div>
        </div>
        <div>
          <div className="text-sm text-slate-500">Arrives</div>
          <div className="text-sm font-bold text-slate-900 mt-0.5">14:30</div>
        </div>
      </div>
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
    },
    {
      n: '2',
      title: 'We agree a rate',
      desc: 'We contact you to agree a freight rate for the corridor and the tonnage.',
    },
    {
      n: '3',
      title: 'You get your portal',
      desc: 'Once terms are agreed we set up your account and send your sign-in details securely.',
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
          <div className="lg:col-span-5 space-y-4">
            <div className="relative rounded-3xl overflow-hidden border border-slate-200 shadow-[0_2px_4px_rgba(15,23,42,0.06),0_30px_60px_-28px_rgba(15,23,42,0.55)]">
              <img
                src="/nigerian_cargo_officer.jpg"
                alt="A Bueno cargo officer in NRC hi-vis and hard hat holding a manifest tablet beside a flat wagon loaded with pallets of Dangote cement, with an NRC locomotive and container gantries behind him"
                className="block w-full h-[420px] object-cover"
                style={{ objectPosition: 'center 30%' }}
              />
              <div className="absolute inset-x-0 bottom-0 pt-11 pb-5 px-5 flex flex-wrap items-end justify-between gap-3 bg-[linear-gradient(to_top,rgba(15,23,42,0.92)_0%,rgba(15,23,42,0.62)_55%,rgba(15,23,42,0)_100%)]">
                <div>
                  <div className="text-base font-bold text-white">Ade Bello</div>
                  <div className="text-sm text-slate-300">Cargo officer · Papalanto terminal</div>
                </div>
                <span className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-brand/20 border border-brand/50 text-brand-200 text-sm font-bold">
                  <span className="w-2 h-2 rounded-full bg-brand" />
                  On site
                </span>
              </div>
            </div>

            <TelemetryCard />
          </div>
        </div>
      </section>

      {/* ─── CLIENTS ────────────────────────────────── */}
      {/*
        The customers we already haul for. This was white-on-black, with the
        line above it set at 10px — the one part of the page that is pure
        reassurance, printed too small to reassure anybody. Same names, on
        white, at a size that reads.
      */}
      <section className="py-14 bg-slate-50 border-y border-slate-100">
        <div className="max-w-7xl mx-auto px-6 lg:px-10">
          <p className="text-base text-center text-slate-500 mb-8">
            We already haul for
          </p>
          <div className="flex flex-wrap items-center justify-center gap-x-10 gap-y-5 lg:gap-x-14">
            {partners.map(p => (
              <span key={p} className="text-base font-bold text-slate-600">
                {p}
              </span>
            ))}
          </div>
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

          <div className="grid sm:grid-cols-3 gap-5 mt-10">
            {steps.map(s => (
              <div
                key={s.n}
                className="bg-white rounded-[20px] p-7 border border-slate-200 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_14px_28px_-22px_rgba(15,23,42,0.35)]"
              >
                <span
                  className="flex items-center justify-center w-11 h-11 rounded-[14px] bg-brand-50 text-brand-text text-xl font-extrabold"
                  style={{ fontFamily: "'Outfit', sans-serif" }}
                >
                  {s.n}
                </span>
                <h3 className="mt-5 text-xl font-bold text-slate-900" style={{ fontFamily: "'Outfit', sans-serif" }}>
                  {s.title}
                </h3>
                <p className="mt-2 text-base text-slate-600 leading-relaxed">{s.desc}</p>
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
        on white, with nothing set below 14px.
      */}
      <footer className="bg-white py-14 px-6 lg:px-10 border-t border-slate-200">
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
              <p className="text-slate-500 mt-1">Lagos · Abeokuta · Ibadan</p>
            </div>
          </div>
        </div>
        <div className="max-w-7xl mx-auto mt-10 pt-7 border-t border-slate-100 text-center text-[15px] text-slate-500">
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
