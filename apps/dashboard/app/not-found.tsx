import Link from 'next/link';

export default function NotFound() {
  return (
    <main className="mx-auto max-w-md px-6 py-24">
      <h1 className="text-[2rem] leading-10 font-semibold tracking-[-0.02em]">Nothing here</h1>
      <p className="mt-2 text-soft">This page does not exist, or not for you.</p>
      <p className="mt-6">
        <Link className="link" href="/">
          Back to the overview
        </Link>
      </p>
    </main>
  );
}
