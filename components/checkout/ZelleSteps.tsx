"use client";

import { useRef, useState } from "react";

type Details = { recipient: string; amount: string; reference: string };

export default function ZelleSteps({ recipient, amount, reference }: Details) {
  const sheet = useRef<HTMLDialogElement>(null);
  const [feedback, setFeedback] = useState("");

  async function copy(label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback(label + " copied.");
    } catch {
      setFeedback("Touch and hold the value to copy it manually.");
    }
  }

  return (
    <section className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm">
      <p className="text-xs font-bold uppercase tracking-widest text-amber-800">Payment pending</p>
      <h2 className="mt-2 text-3xl font-semibold tabular-nums">${amount}</h2>
      {recipient && (
        <div className="my-4 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-gray-50 p-3">
          <div>
            <p className="text-xs font-medium text-gray-600">Zelle® tag</p>
            <strong className="select-all text-lg">{recipient}</strong>
          </div>
          <button type="button" onClick={() => copy("Zelle tag", recipient)}
            className="min-h-[44px] rounded-lg bg-gray-900 px-4 text-sm font-medium text-white">Copy tag</button>
          <p role="status" className="w-full empty:hidden text-sm">{feedback}</p>
        </div>
      )}
      <p className="mt-2 text-sm">Open Zelle in your banking app and paste the tag. Check the recipient before sending. Use {reference} as the memo.</p>
      {recipient ? (
        <>
          <button type="button" onClick={() => { setFeedback(""); sheet.current?.showModal(); }}
            className="mt-4 min-h-12 w-full rounded-xl bg-black px-3 py-3 font-semibold text-white">
            View payment steps
          </button>
          <dialog ref={sheet} aria-labelledby="zelle-title" data-clarity-mask="true"
            className="fixed inset-0 m-auto max-h-[90dvh] w-[92vw] max-w-md overflow-y-auto rounded-2xl bg-white p-5 text-gray-900 backdrop:bg-black/50">
            <div className="flex items-center justify-between gap-2">
              <h2 id="zelle-title" className="text-xl font-semibold">Pay with Zelle</h2>
              <button type="button" className="min-h-11 px-2 underline" onClick={() => sheet.current?.close()}>Close</button>
            </div>
            <p className="my-3 text-sm">1. Copy the tag below. Open your banking app and select Zelle.</p>
            {[["Zelle tag", recipient], ["Amount", amount], ["Memo", reference]].map(([label, value]) => (
              <div key={label} className="flex items-center justify-between gap-2 border-b py-2">
                <div className="min-w-0"><div className="text-xs text-gray-600">{label}</div>
                  <strong className="select-all break-all">{label === "Amount" ? "$" : ""}{value}</strong>
                </div>
                <button type="button" aria-label={"Copy " + label} onClick={() => copy(label, value)}
                  className="min-h-11 rounded-lg bg-gray-100 px-4 font-medium">Copy</button>
              </div>
            ))}
            <p role="status" className="my-2 min-h-6 text-sm">{feedback}</p>
            <p className="mb-3 text-sm">2. Paste the tag and verify the recipient. Enter the exact amount and memo. If your bank cannot find the tag, contact us before paying.</p>
            <p className="text-sm">Already paid? Do not send again. We’ll email you after we verify payment.</p>
            <a className="mt-3 block break-all underline" href="mailto:support@aminobased.com">Need help? Email support</a>
          </dialog>
        </>
      ) : <p className="mt-3">Payment details are being verified. Contact <a className="break-all underline" href="mailto:support@aminobased.com">support@aminobased.com</a> before paying.</p>}
      <p className="mt-3 text-sm text-gray-600">Already paid? Wait for our confirmation email. Do not pay again. To return later, choose “View Order Status” in your order email.</p>
      <button type="button" onClick={() => window.location.reload()} className="mt-2 min-h-11 text-sm underline">Refresh payment status</button>
    </section>
  );
}
