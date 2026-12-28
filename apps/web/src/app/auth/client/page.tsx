'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

export default function ClientPage() {
  const router = useRouter();
  useEffect(() => {
    // `?category=CUSTOMER` used to be appended here. The login page never
    // read it — there is one sign-in form and the account's own role decides
    // where it lands — so the parameter did nothing except appear in the
    // address bar and suggest a customer-specific flow that does not exist.
    router.replace('/auth/login');
  }, [router]);

  return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center text-xs font-bold text-slate-500">
      Redirecting to Bueno Logistics Sign In...
    </div>
  );
}
