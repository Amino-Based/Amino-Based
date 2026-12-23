"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useStripe, useElements, PaymentElement } from "@stripe/react-stripe-js";
import { useCartStore } from "@/lib/cart/store";
import {
  createPayloadOrder,
  createPaymentIntent,
  syncPaymentStatus,
  type CreateOrderInput,
} from "@/app/(frontend)/checkout/actions";

type StripeCheckoutFormProps = {
  amount: number;
  orderInput: Omit<CreateOrderInput, "paymentMethod">;
  onOrderPlaced?: () => void;
};

export default function StripeCheckoutForm({ amount, orderInput, onOrderPlaced }: StripeCheckoutFormProps) {
  const stripe = useStripe();
  const elements = useElements();
  const router = useRouter();
  const [isProcessing, setIsProcessing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!stripe || !elements) return;

    setIsProcessing(true);
    setError(null);

    try {
      const { error: submitError } = await elements.submit();
      if (submitError) {
        setError(submitError.message || "Please check your payment details and try again.");
        setIsProcessing(false);
        return;
      }

      const result = await createPayloadOrder({
        ...orderInput,
        paymentMethod: "stripe",
      });
      if (!result.ok) {
        setError(result.message);
        setIsProcessing(false);
        return;
      }
      const { orderId } = result;

      const { clientSecret } = await createPaymentIntent(Math.round(amount * 100), orderId);

      if (!clientSecret) {
        setError("Could not initialize payment. Please try again.");
        setIsProcessing(false);
        return;
      }

      const { error: confirmError, paymentIntent } = await stripe.confirmPayment({
        elements,
        clientSecret,
        confirmParams: {
          return_url: `${window.location.origin}/order-confirmation/${orderId}`,
        },
        redirect: "if_required",
      });

      if (confirmError) {
        setError(confirmError.message || "Your payment could not be processed.");
        setIsProcessing(false);
        return;
      }

      if (paymentIntent?.status === "succeeded") {
        await syncPaymentStatus(paymentIntent.id, orderId);
      }

      onOrderPlaced?.();
      useCartStore.getState().clear();
      router.push(`/order-confirmation/${orderId}`);
    } catch (err) {
      console.error("Stripe checkout failed:", err);
      setError("Something went wrong while processing your payment. Please try again.");
      setIsProcessing(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-6">
      <PaymentElement options={{ layout: "tabs" }} />

      {error && (
        <div className="text-xs text-red-600 bg-red-50 border border-red-200 p-3">
          {error}
        </div>
      )}

      {/* Kept visually identical to the checkout CTA. See the note there: h-14 and
          scale-[0.98] replace py-4.5 / scale-98, which Tailwind v3 does not generate. */}
      <button
        type="submit"
        disabled={!stripe || !elements || isProcessing}
        className="flex w-full h-14 items-center justify-center gap-3 rounded-lg bg-[#121214] px-6 text-xs font-bold uppercase tracking-[0.2em] text-white shadow-md transition-all hover:bg-black hover:shadow-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900 focus-visible:ring-offset-2 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-[#121214] disabled:active:scale-100 sm:text-sm"
      >
        {isProcessing && (
          <svg className="h-4 w-4 shrink-0 animate-spin" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-90" fill="currentColor" d="M4 12a8 8 0 0 1 8-8v4a4 4 0 0 0-4 4H4z" />
          </svg>
        )}
        <span>{isProcessing ? "Processing payment…" : `Pay and place order — $${amount.toFixed(2)}`}</span>
      </button>
    </form>
  );
}
