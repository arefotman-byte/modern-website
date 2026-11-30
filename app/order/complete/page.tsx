// Stripe redirects here after payment. This page deliberately does NOT mark
// anything as paid: only a verified webhook can do that (invariant I3).
export default function OrderComplete() {
  return (
    <main>
      <h1>Thank you</h1>
      <p>We are confirming your payment. You will receive a confirmation once it is complete.</p>
    </main>
  );
}
