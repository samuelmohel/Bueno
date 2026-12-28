'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';

/**
 * The last screen before the user gives up, so it says something useful.
 *
 * This page used to print "500" in forty-eight point type on a black field,
 * over the line "An operational error occurred while rendering this view."
 * That is wrong twice over. There is no HTTP 500 involved — nothing failed on
 * the server, the browser crashed while drawing a screen — so anyone reading
 * it goes looking for a server fault that does not exist. And it discarded
 * the one thing that identifies the fault: the error itself.
 *
 * It now shows the real message, offers it on the clipboard in one press, and
 * says plainly that the work already saved is safe.
 */
export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    console.error('[Bueno] unhandled error', error);
  }, [error]);

  const detail = [
    `Error: ${error.message || '(no message)'}`,
    error.digest ? `Digest: ${error.digest}` : null,
    `Page: ${typeof window !== 'undefined' ? window.location.href : 'unknown'}`,
    `Time: ${new Date().toISOString()}`,
    '',
    error.stack || '(no stack)',
  ]
    .filter(Boolean)
    .join('\n');

  const copy = () => {
    navigator.clipboard?.writeText(detail).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 4000);
      },
      () => {
        /* Clipboard refused — the text is on screen regardless. */
      }
    );
  };

  return (
    <div className="min-h-screen bg-white text-slate-900 flex items-center justify-center p-6 font-sans">
      <div className="w-full max-w-2xl">
        <h1 className="text-3xl font-extrabold tracking-tight" style={{ fontFamily: "'Outfit', sans-serif" }}>
          This screen stopped working
        </h1>
        <p className="mt-3 text-lg text-slate-600 leading-relaxed">
          The problem is in the page, not on the server — nothing you had already saved has been
          lost. Try the screen again, and if it keeps happening, send us the details below.
        </p>

        <p className="mt-7 text-base font-semibold text-slate-900">What went wrong</p>
        <pre className="mt-1 whitespace-pre-wrap break-words rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-800">
          {error.message || 'No message was given.'}
          {error.digest ? `\n\nReference: ${error.digest}` : ''}
        </pre>

        <div className="mt-6 flex flex-wrap gap-3">
          <button
            onClick={() => reset()}
            className="bg-brand hover:bg-brand-dark text-white text-base font-bold px-6 py-3 rounded-xl transition-colors"
          >
            Try again
          </button>
          <button
            onClick={copy}
            className="bg-white hover:bg-slate-50 text-slate-800 text-base font-bold px-6 py-3 rounded-xl border border-slate-300 transition-colors"
          >
            {copied ? 'Copied — send it to support' : 'Copy the details'}
          </button>
          <Link
            href="/dashboard"
            className="bg-white hover:bg-slate-50 text-slate-800 text-base font-bold px-6 py-3 rounded-xl border border-slate-300 transition-colors"
          >
            Back to the dashboard
          </Link>
        </div>
      </div>
    </div>
  );
}
