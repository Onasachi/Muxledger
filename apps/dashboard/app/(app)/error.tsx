'use client';

export default function ErrorPage({ reset }: { error: Error; reset: () => void }) {
  return (
    <div role="alert" className="rounded-md bg-bad-bg px-4 py-3 text-bad">
      <p className="font-semibold">MuxLedger did not answer</p>
      <p className="mt-1 text-sm">Nothing was changed. Check that the API service is running.</p>
      <button type="button" className="button-quiet mt-3" onClick={reset}>
        Try again
      </button>
    </div>
  );
}
