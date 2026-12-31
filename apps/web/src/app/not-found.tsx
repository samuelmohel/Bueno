import Link from 'next/link';

/**
 * The 404 page, which belonged to a different company.
 *
 * It read "does not exist on CargoTrace Platform" — a product name that is
 * not ours — in amber on slate-900, and its only way out was a button to
 * /dashboard. Most people who land here are not signed in, so that button
 * sent them to a screen that would bounce them straight to the login form.
 * Someone who mistyped a tracking URL ended up at a sign-in page for a
 * company whose name they had just been shown wrongly.
 *
 * Our name, our colours, and two ways out: the public site, and the tracker,
 * which is what a customer who reached a broken link was most likely after.
 */
export default function NotFound() {
  return (
    <div className="min-h-screen bg-white text-slate-900 flex items-center justify-center p-6 font-sans">
      <div className="w-full max-w-xl text-center">
        <h1
          className="text-3xl sm:text-4xl font-extrabold tracking-tight"
          style={{ fontFamily: "'Outfit', sans-serif" }}
        >
          We could not find that page
        </h1>
        <p className="mt-4 text-lg text-slate-600 leading-relaxed">
          The link may be out of date, or the address may have been typed with a small
          mistake in it. Nothing has gone wrong with your consignment.
        </p>

        <div className="mt-8 flex flex-wrap gap-3 justify-center">
          <Link
            href="/"
            className="bg-brand hover:bg-brand-dark text-white text-base font-bold px-6 py-3 rounded-xl transition-colors"
          >
            Back to Bueno Logistics
          </Link>
          <Link
            href="/tracking"
            className="bg-white hover:bg-slate-50 text-slate-800 text-base font-bold px-6 py-3 rounded-xl border border-slate-300 transition-colors"
          >
            Track a consignment
          </Link>
        </div>
      </div>
    </div>
  );
}
