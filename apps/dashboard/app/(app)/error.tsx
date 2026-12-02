'use client';

export default function ErrorPage({ reset }: { error: Error; reset: () => void }) {
  return (
    <div role="alert" className="border border-l-4 border-line border-l-bad bg-sheet px-4 py-3">
      <p className="font-semibold">MuxLedger did not answer</p>
      <p className="mt-1 text-sm">Nothing was changed. Check that the API service is running.</p>
      <button type="button" className="button-quiet mt-3" onClick={reset}>
        Try again
      </button>
    </div>
  );
}
