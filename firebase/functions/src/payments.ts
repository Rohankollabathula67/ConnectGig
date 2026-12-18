/**
 * ConnectGig — Payments Engine (§5.1, §3.5)
 * Cloud Functions for creating payment orders, verifying signatures,
 * handling Razorpay Webhooks idempotently, and writing secure ledgers.
 */

import { onCall, onRequest, HttpsError } from 'firebase-functions/v2/https';
import * as admin from 'firebase-admin';
import * as crypto from 'crypto';

const RAZORPAY_ORDERS_URL = 'https://api.razorpay.com/v1/orders';

if (admin.apps.length === 0) {
  admin.initializeApp();
}

const db = admin.firestore();

/**
 * Shared Atomic Processor: Marks payment paid, updates request, creates ledger entry,
 * and atomically increments provider earnings and completed jobs.
 */
async function processSuccessfulPayment(params: {
  orderId: string;
  paymentId: string;
  signature: string;
  requestId: string;
  workerId?: string | null;
  amount: number;
}) {
  const { orderId, paymentId, signature, requestId, amount } = params;

  return await db.runTransaction(async (transaction) => {
    const paymentRef = db.collection('payments').doc(orderId);
    const serviceRequestRef = db.collection('serviceRequests').doc(requestId);

    const paymentDoc = await transaction.get(paymentRef);
    const requestDoc = await transaction.get(serviceRequestRef);

    if (!paymentDoc.exists) {
      throw new Error(`Payment record ${orderId} does not exist.`);
    }
    if (!requestDoc.exists) {
      throw new Error(`Service request ${requestId} does not exist.`);
    }

    const paymentData = paymentDoc.data();
    // Idempotency check: if already paid, return early
    if (paymentData?.status === 'paid') {
      return { success: true, message: 'Payment already processed (idempotent).' };
    }

    const requestData = requestDoc.data();
    const workerId = params.workerId || paymentData?.workerId || requestData?.acceptedProviderId;
    const category = requestData?.category || 'Service';

    // Calculate platform fee and net worker payout (10% platform commission)
    const grossAmount = Number(amount) || Number(paymentData?.amount) || 0;
    const platformFee = Math.round(grossAmount * 0.10);
    const netPayout = grossAmount - platformFee;

    // 1. Mark payment record paid
    transaction.update(paymentRef, {
      paymentId,
      signature: signature || 'webhook_verified',
      status: 'paid',
      grossAmount,
      platformFee,
      netPayout,
      paidAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    // 2. Mark service request paid and completed
    transaction.update(serviceRequestRef, {
      paymentStatus: 'paid',
      paymentTransactionId: paymentId,
      paymentAmount: grossAmount,
      paidAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    // 3. Secure ledger entry for worker
    if (workerId) {
      const providerRef = db.collection('providers').doc(workerId);
      const ledgerRef = providerRef.collection('ledger').doc(paymentId);

      transaction.set(ledgerRef, {
        id: paymentId,
        orderId,
        requestId,
        title: `${category} Service`,
        category,
        date: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
        grossAmount,
        platformFee,
        amount: netPayout,
        type: 'credit',
        status: 'paid',
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      // 4. Atomically update provider earnings and completed jobs
      transaction.set(
        providerRef,
        {
          totalEarnings: admin.firestore.FieldValue.increment(netPayout),
          walletBalance: admin.firestore.FieldValue.increment(netPayout),
          totalJobsCompleted: admin.firestore.FieldValue.increment(1),
          totalJobs: admin.firestore.FieldValue.increment(1),
          lastJobCompletedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }

    return {
      success: true,
      message: 'Payment successfully settled, ledger updated, and provider credited.',
      netPayout,
    };
  });
}

/** Reads Razorpay credentials. Fails closed: payments are refused when they are missing. */
function getRazorpayCredentials(): { keyId: string; keySecret: string } {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) {
    console.error('[Payments] RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are not configured.');
    throw new HttpsError('failed-precondition', 'Payments are not configured on the server.');
  }
  return { keyId, keySecret };
}

/** Constant-time comparison of two hex HMAC digests. */
function hmacMatches(secret: string, payload: string | Buffer, signature: unknown): boolean {
  if (typeof signature !== 'string' || signature.length === 0) return false;
  const expected = Buffer.from(crypto.createHmac('sha256', secret).update(payload).digest('hex'), 'utf8');
  const received = Buffer.from(signature, 'utf8');
  return expected.length === received.length && crypto.timingSafeEqual(expected, received);
}

/**
 * Creates a real Razorpay order for an accepted service request and stores a pending
 * payment record keyed by the Razorpay order id. The amount comes from the request
 * document (estimatedCost) whenever it is set, never trusted blindly from the client.
 */
export const createPaymentOrder = onCall(
  { cors: true },
  async (request) => {
    const { auth, data } = request;

    if (!auth) {
      throw new HttpsError('unauthenticated', 'User must be authenticated to initiate payment.');
    }

    const requestId = data?.requestId;
    if (typeof requestId !== 'string' || !requestId) {
      throw new HttpsError('invalid-argument', 'Missing or invalid requestId.');
    }

    const { keyId, keySecret } = getRazorpayCredentials();

    const requestDoc = await db.collection('serviceRequests').doc(requestId).get();
    if (!requestDoc.exists) {
      throw new HttpsError('not-found', 'Service request not found.');
    }

    const requestData = requestDoc.data() || {};
    if (requestData.clientId !== auth.uid) {
      throw new HttpsError('permission-denied', 'Only the client can pay for this service request.');
    }
    if (!requestData.acceptedProviderId) {
      throw new HttpsError('failed-precondition', 'This request has no assigned provider yet.');
    }
    if (!['accepted', 'in_progress', 'completed'].includes(requestData.status)) {
      throw new HttpsError('failed-precondition', `Cannot pay for a request in status "${requestData.status}".`);
    }
    if (requestData.paymentStatus === 'paid') {
      throw new HttpsError('already-exists', 'This request has already been paid.');
    }

    const storedCost = Number(requestData.estimatedCost);
    const amount = storedCost > 0 ? storedCost : Number(data?.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 500000) {
      throw new HttpsError('invalid-argument', 'Invalid payment amount.');
    }
    const amountInPaise = Math.round(amount * 100);

    // Create the order with Razorpay so that its checkout signature can be verified later.
    const rzpResponse = await fetch(RAZORPAY_ORDERS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,
      },
      body: JSON.stringify({
        amount: amountInPaise,
        currency: 'INR',
        receipt: requestId.slice(0, 40),
        notes: { requestId, clientId: auth.uid },
      }),
    });

    if (!rzpResponse.ok) {
      console.error('[Payments] Razorpay order creation failed:', rzpResponse.status, await rzpResponse.text());
      throw new HttpsError('unavailable', 'Could not create payment order. Please try again.');
    }

    const order = (await rzpResponse.json()) as { id: string; amount: number; currency: string };

    await db.collection('payments').doc(order.id).set({
      orderId: order.id,
      requestId,
      clientId: auth.uid,
      workerId: requestData.acceptedProviderId,
      amount,
      amountInPaise,
      currency: 'INR',
      status: 'created',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    return {
      orderId: order.id,
      amount,
      amountInPaise,
      currency: 'INR',
      keyId,
    };
  }
);

/**
 * Verifies the Razorpay checkout signature (HMAC of "orderId|paymentId") and settles
 * the payment. Only the client who created the order may call this, and the request id
 * is always taken from the stored payment record.
 */
export const verifyPaymentSignature = onCall(
  { cors: true },
  async (request) => {
    const { auth, data } = request;

    if (!auth) {
      throw new HttpsError('unauthenticated', 'User must be authenticated.');
    }

    const orderId = data?.orderId;
    const paymentId = data?.paymentId;
    const signature = data?.signature;

    if (typeof orderId !== 'string' || !orderId || typeof paymentId !== 'string' || !paymentId) {
      throw new HttpsError('invalid-argument', 'Missing orderId or paymentId.');
    }

    const { keySecret } = getRazorpayCredentials();

    if (!hmacMatches(keySecret, `${orderId}|${paymentId}`, signature)) {
      throw new HttpsError('permission-denied', 'Invalid payment signature.');
    }

    const paymentDoc = await db.collection('payments').doc(orderId).get();
    if (!paymentDoc.exists) {
      throw new HttpsError('not-found', 'Payment order not found.');
    }

    const paymentData = paymentDoc.data() || {};
    if (paymentData.clientId !== auth.uid) {
      throw new HttpsError('permission-denied', 'This payment belongs to another user.');
    }
    if (data?.requestId && data.requestId !== paymentData.requestId) {
      throw new HttpsError('invalid-argument', 'requestId does not match this payment order.');
    }

    try {
      return await processSuccessfulPayment({
        orderId,
        paymentId,
        signature,
        requestId: paymentData.requestId,
        workerId: paymentData.workerId,
        amount: Number(paymentData.amount) || 0,
      });
    } catch (err: any) {
      console.error('[Payments] Payment settlement failed:', err);
      throw new HttpsError('internal', 'Payment settlement error.');
    }
  }
);

/**
 * HTTP Webhook: Receives Razorpay asynchronous webhook notifications.
 * Rejects every call unless RAZORPAY_WEBHOOK_SECRET is set and the signature over the
 * raw body matches; settles only when the captured amount matches the stored order.
 */
export const handleRazorpayWebhook = onRequest(
  { cors: false },
  async (req, res) => {
    if (req.method !== 'POST') {
      res.status(405).send('Method Not Allowed');
      return;
    }

    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!webhookSecret) {
      console.error('[Webhook] RAZORPAY_WEBHOOK_SECRET is not configured; rejecting webhook.');
      res.status(503).send('Webhook not configured');
      return;
    }

    const webhookSignature = req.headers['x-razorpay-signature'];
    const rawBody: Buffer | undefined = (req as any).rawBody;
    if (!rawBody || !hmacMatches(webhookSecret, rawBody, webhookSignature)) {
      console.error('[Webhook] Missing or invalid signature.');
      res.status(400).send('Invalid signature');
      return;
    }

    const event = req.body;
    const headerEventId = req.headers['x-razorpay-event-id'];
    const eventId =
      (typeof headerEventId === 'string' && headerEventId) ||
      event?.event_id ||
      `${event?.event}_${event?.payload?.payment?.entity?.id}`;

    // Idempotency check via processedWebhooks collection
    const eventRef = db.collection('processedWebhooks').doc(String(eventId));
    if ((await eventRef.get()).exists) {
      res.status(200).json({ status: 'ok', message: 'Event already processed' });
      return;
    }

    try {
      if (event?.event === 'payment.captured' || event?.event === 'order.paid') {
        const paymentEntity = event?.payload?.payment?.entity;
        const orderId = paymentEntity?.order_id;
        const paymentId = paymentEntity?.id;
        const capturedPaise = Number(paymentEntity?.amount) || 0;

        if (orderId && paymentId) {
          const paymentDoc = await db.collection('payments').doc(orderId).get();
          if (paymentDoc.exists) {
            const paymentData = paymentDoc.data() || {};
            const expectedPaise = Number(paymentData.amountInPaise) || Math.round(Number(paymentData.amount) * 100);

            if (capturedPaise !== expectedPaise) {
              console.error(`[Webhook] Amount mismatch for ${orderId}: captured ${capturedPaise}, expected ${expectedPaise}.`);
            } else {
              await processSuccessfulPayment({
                orderId,
                paymentId,
                signature: 'webhook_verified',
                requestId: paymentData.requestId,
                workerId: paymentData.workerId,
                amount: Number(paymentData.amount) || 0,
              });
            }
          }
        }
      }

      await eventRef.set({
        eventId,
        event: event?.event,
        processedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      res.status(200).json({ status: 'success' });
    } catch (err: any) {
      console.error('[Webhook] Error processing webhook event:', err);
      res.status(500).json({ status: 'error' });
    }
  }
);
