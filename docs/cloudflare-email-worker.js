// Cloudflare Email Worker for remove@ratemyfather.com
// (Round 8 L-1). Deploy this in the Cloudflare dashboard as an
// Email Worker and bind it to the remove@ routing rule. It
// forwards the envelope sender, the provider's
// Authentication-Results header, subject and plain-text body
// to the site's inbound handler, authenticated with the shared
// secret. It never replies and never forwards mail anywhere.
//
// Worker secrets/variables to set in Cloudflare:
//   INBOUND_EMAIL_SECRET  same value as the Render env var
//   HANDLER_URL           https://ratemyfather.com/api/inbound-email
export default {
  async email(message, env) {
    const raw = await new Response(message.raw).text();
    // Plain-text part is enough: the confirmation code is a
    // standalone six-character token. Cap the size forwarded.
    const text = raw.slice(0, 65536);
    const res = await fetch(env.HANDLER_URL || 'https://ratemyfather.com/api/inbound-email', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.INBOUND_EMAIL_SECRET}`,
      },
      body: JSON.stringify({
        from: message.from,
        to: message.to,
        subject: message.headers.get('subject') || '',
        authenticationResults: message.headers.get('authentication-results') || '',
        messageId: message.headers.get('message-id') || '',
        text,
      }),
    });
    if (!res.ok) {
      // Reject so the sender's server retries rather than the
      // confirmation being silently lost.
      message.setReject(`handler returned ${res.status}`);
    }
  },
};
