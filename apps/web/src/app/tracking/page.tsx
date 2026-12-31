'use client';

import { Suspense, useState, useEffect } from 'react';
import { useSearchParams } from 'next/navigation';
import PublicTrackingMap from '../../components/PublicTrackingMap';
import Link from 'next/link';

const TERMINAL_NAMES: Record<string, string> = {
  EWK: 'Ewekoro Terminal',
  ITO: 'Itori Junction',
  MNY: 'Moniya Yard (Ibadan)',
  ILR: 'Ilorin Freight Hub',
  APT: 'Apapa Maritime Port',
};

function TrackingContent() {
  const searchParams = useSearchParams();
  const initialCode = searchParams?.get('code') ?? searchParams?.get('id') ?? searchParams?.get('deal') ?? '';

  const [inputCode, setInputCode] = useState(initialCode);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [trackingData, setTrackingData] = useState<any>(null);

  /**
   * Look up a consignment.
   *
   * Queries the public tracking endpoint. The previous implementation read
   * localStorage — which is empty for an anonymous visitor, the only kind of
   * person who uses this page — and otherwise matched three hardcoded demo
   * references, so the advertised tracking feature never actually worked for a
   * real customer.
   */
  const handleSearch = async (codeToSearch: string) => {
    const term = codeToSearch.trim().toUpperCase();
    if (!term) return;

    setLoading(true);
    setError(null);

    try {
      const res = await fetch(`/api/public_track.php?ref=${encodeURIComponent(term)}`, {
        cache: 'no-store',
      });

      if (res.status === 404) {
        setError(
          `No consignment found for reference "${term}". Please check the trip, ` +
            'deal or tracking reference on your dispatch notice.'
        );
        setTrackingData(null);
        return;
      }

      if (res.status === 429) {
        setError('Too many lookups from this connection. Please wait a moment and try again.');
        setTrackingData(null);
        return;
      }

      if (!res.ok) {
        setError('Tracking is temporarily unavailable. Please try again shortly.');
        setTrackingData(null);
        return;
      }

      const payload = await res.json();
      const d = payload?.data;
      if (!d) {
        setError(`No consignment found for reference "${term}".`);
        setTrackingData(null);
        return;
      }

      const quantity = Number(d.quantity) || 0;
      const isBags = String(d.unit ?? '').toLowerCase().includes('bag');

      setTrackingData({
        bookingCode: d.reference,
        dealId: d.dealNumber,
        trainNumber: d.reference,
        clientName: d.consignee,
        status: d.tripStatus,
        origin: d.origin,
        destination: d.destination,
        speed: d.position?.speed ?? 0,
        signalQuality: d.position?.lat ? 'GPS' : 'TERMINAL_BEACON',
        cargoTypeName: d.cargoType || 'Industrial cargo',
        // A 50kg bag is 0.05 tonnes; tonnage values pass through unchanged.
        cargoWeightTonnes: isBags ? Math.round(quantity * 0.05) : quantity,
        loadedQty: quantity,
        curLat: d.position?.lat ?? null,
        curLng: d.position?.lng ?? null,
        breadcrumbs: d.breadcrumbs ?? [],
        departedAt: d.departedAt,
        completedAt: d.completedAt,
        lastUpdated: d.lastUpdated,
      });
    } catch {
      setError('Cannot reach the tracking service. Please check your connection.');
      setTrackingData(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (initialCode) {
      handleSearch(initialCode);
    }
  }, [initialCode]);

  return (
    <main id="main-content" className="min-h-screen bg-slate-50 py-10 px-4 sm:px-6 font-sans">
      <div className="max-w-5xl mx-auto">
        {/*
          This page belonged to a different company.

          It carried a "CT" chip and the wordmark "CargoTrace" in amber, over
          a badge reading LIVE CORRIDOR TELEMETRY ENGINE, with an amber search
          button — no Bueno logo, no green, nowhere on it the name of the firm
          a customer had just clicked away from. Somebody following "Track a
          Consignment" from the landing page arrived at what looked like
          another business entirely, and reasonably wondered whether they had
          been redirected somewhere they should not type a reference into.

          Same page, same behaviour, our own name and colours on it.
        */}
        <div className="flex items-center justify-between gap-4 mb-8">
          <Link href="/">
            <img src="/bueno_logo.png" alt="Bueno Logistics Limited" className="h-10 sm:h-12 object-contain" />
          </Link>
          <Link
            href="/auth/login"
            className="bg-brand hover:bg-brand-dark text-white text-sm font-bold px-5 py-3 rounded-xl transition-colors shadow-sm"
          >
            Staff Sign In
          </Link>
        </div>

        {/* Title */}
        <div className="text-center mb-8">
          <h1
            className="text-3xl sm:text-4xl font-extrabold text-slate-900 mb-3 tracking-tight"
            style={{ fontFamily: "'Outfit', sans-serif" }}
          >
            Where is my consignment?
          </h1>
          {/*
            The example references here were invented — CN-2026-0451 and
            BU-TRK-8839, the same fake number the landing page used to show.
            A customer who copies the example instead of their own reference
            gets a 404 and concludes the tracker is broken. The shape of a
            reference is explained below, where it belongs, without a number
            that can be mistaken for a working one.
          */}
          <p className="text-slate-600 text-base max-w-lg mx-auto leading-relaxed">
            Type the reference from your dispatch notice or waybill to see where your
            train is, which stations it has passed, and when it is expected.
          </p>
        </div>

        {/* Search Input Card */}
        <div className="bg-white p-4 sm:p-5 rounded-3xl border border-slate-200 shadow-md mb-8 max-w-xl mx-auto">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleSearch(inputCode);
            }}
            className="flex flex-col sm:flex-row gap-2.5"
          >
            {/*
              The field was 12px monospace with a 12px label. This is the one
              control on the page, typed by somebody holding a paper waybill,
              often on a phone. It is now 16px — small enough text in a field
              is also what makes people mistype a reference and conclude the
              tracker does not work.
            */}
            <label htmlFor="tracking-reference" className="sr-only">
              Consignment or deal reference
            </label>
            <input
              id="tracking-reference"
              type="text"
              placeholder="Enter your reference"
              value={inputCode}
              onChange={(e) => setInputCode(e.target.value)}
              className="flex-1 bg-slate-50 border border-slate-200 rounded-xl px-4 py-3.5 text-base font-mono font-bold text-slate-900 placeholder:font-sans placeholder:font-normal placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-brand focus:bg-white uppercase transition-all"
            />
            <button
              type="submit"
              disabled={loading || !inputCode.trim()}
              className="bg-brand hover:bg-brand-dark disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold text-base px-7 py-3.5 rounded-xl transition-colors shadow-sm flex items-center justify-center gap-2"
            >
              {loading ? 'Searching…' : 'Track it →'}
            </button>
          </form>
        </div>

        {error && (
          <div className="bg-rose-50 border border-rose-200 text-rose-800 p-4 rounded-2xl max-w-xl mx-auto mb-8 text-center text-xs font-bold">
            {error}
          </div>
        )}

        {/* Tracking Map & Details */}
        {trackingData && (
          <div className="space-y-6 animate-fade-up">
            {/* Metadata Summary Banner */}
            {/*
              This was white on slate-900 with labels at 10px — the answer to
              the question the customer came here to ask, set smaller than
              anything else on the page. White card, brand green on the one
              figure that changes, nothing below 14px.
            */}
            <div className="bg-white rounded-3xl p-6 shadow-sm border border-slate-200 flex flex-wrap items-center justify-between gap-5">
              <div>
                <div className="flex flex-wrap items-center gap-2 mb-1">
                  <span className="text-brand-text font-mono text-base font-bold">{trackingData.bookingCode}</span>
                  {trackingData.dealId && (
                    <span className="text-slate-500 text-sm font-mono">({trackingData.dealId})</span>
                  )}
                </div>
                <h2 className="text-2xl font-extrabold text-slate-900" style={{ fontFamily: "'Outfit', sans-serif" }}>
                  {trackingData.clientName}
                </h2>
                <p className="text-base text-slate-600 mt-0.5">{trackingData.cargoTypeName}</p>
              </div>

              <div className="flex flex-wrap gap-3">
                <div className="bg-brand-50 border border-brand-100 rounded-2xl px-5 py-3 text-center">
                  <div className="text-sm text-slate-600">Status</div>
                  <div className="text-base font-bold text-brand-text mt-0.5">
                    {trackingData.status?.replace(/_/g, ' ')}
                  </div>
                </div>
                {trackingData.trainNumber && (
                  <div className="bg-slate-50 border border-slate-200 rounded-2xl px-5 py-3 text-center">
                    <div className="text-sm text-slate-600">Train</div>
                    <div className="text-base font-mono font-bold text-slate-900 mt-0.5">
                      {trackingData.trainNumber}
                    </div>
                  </div>
                )}
                <div className="bg-slate-50 border border-slate-200 rounded-2xl px-5 py-3 text-center">
                  <div className="text-sm text-slate-600">Payload</div>
                  <div className="text-base font-mono font-bold text-slate-900 mt-0.5">
                    {trackingData.cargoWeightTonnes} tonnes
                  </div>
                </div>
              </div>
            </div>

            {/* Map Component */}
            <PublicTrackingMap data={trackingData} />
          </div>
        )}

        {!trackingData && !loading && !error && (
          <div className="bg-white rounded-3xl border border-slate-200 p-8 text-center max-w-xl mx-auto shadow-sm">
            <h3 className="text-xl font-bold text-slate-900 mb-2" style={{ fontFamily: "'Outfit', sans-serif" }}>
              Where to find your reference
            </h3>
            {/*
              "It looks like TRP-8841" invited people to type TRP-8841, which
              is not a consignment. Describing the shape is as useful and
              cannot be copied by mistake.
            */}
            <p className="text-base text-slate-600 leading-relaxed">
              Your reference is on the dispatch notice emailed when your consignment
              departs, and on the waybill issued at the loading siding. It is three
              letters, a dash, then four numbers.
            </p>
            <p className="text-base text-slate-600 mt-4">
              If you have a portal account you can see your full consignment history after{' '}
              <Link href="/auth/login" className="text-brand-text font-semibold hover:underline">
                signing in
              </Link>.
            </p>
          </div>
        )}
      </div>
    </main>
  );
}

export default function PublicTrackingPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-slate-50 flex items-center justify-center text-xs text-slate-400">Loading tracker...</div>}>
      <TrackingContent />
    </Suspense>
  );
}
