/**
 * ConnectGig — Payments Engine (§5.1, §3.5)
 * Cloud Functions for creating payment orders, verifying signatures,
 * handling Razorpay Webhooks idempotently, and writing secure ledgers.
 */

import { onCall, onRequest, HttpsError } from 'firebase-functions/v2/https';
import * as admin from 'firebase-admin';
import * as crypto from 'crypto';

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

/**
 * Creates an order receipt document and initiates payment processing
 */
export const createPaymentOrder = onCall(
  { cors: true },
  async (request) => {
    const { auth, data } = request;

    if (!auth) {
      throw new HttpsError('unauthenticated', 'User must be authenticated to initiate payment.');
    }

    const { requestId, amount } = data;
    if (!requestId || !amount || amount <= 0) {
      throw new HttpsError('invalid-argument', 'Missing or invalid requestId/amount.');
    }

    // Verify request exists
    const requestDoc = await db.collection('serviceRequests').doc(requestId).get();
    if (!requestDoc.exists) {
      throw new HttpsError('not-found', 'Service request not found.');
    }

    const requestData = requestDoc.data();
    if (requestData?.clientId !== auth.uid) {
      throw new HttpsError('permission-denied', 'Only the client can pay for this service request.');
    }

    const orderId = `order_${Date.now()}_${Math.floor(Math.random() * 10000)}`;

    // Store pending payment in payments collection
    await db.collection('payments').doc(orderId).set({
      orderId,
      requestId,
      clientId: auth.uid,
      workerId: requestData.acceptedProviderId || null,
      amount,
      currency: 'INR',
      status: 'created',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    return {
      orderId,
      amount,
      currency: 'INR',
      keyId: process.env.RAZORPAY_KEY_ID || 'rzp_test_placeholder',
    };
  }
);

/**
 * Verifies payment transaction signature and marks request as paid via callable
 */
export const verifyPaymentSignature = onCall(
  { cors: true },
  async (request) => {
    const { auth, data } = request;

    if (!auth) {
      throw new HttpsError('unauthenticated', 'User must be authenticated.');
    }

    const { orderId, paymentId, signature, requestId } = data;

    if (!orderId || !paymentId || !requestId) {
      throw new HttpsError('invalid-argument', 'Missing orderId, paymentId, or requestId.');
    }

    const razorpaySecret = process.env.RAZORPAY_KEY_SECRET;

    // Enforce HMAC signature check when secret is configured
    if (razorpaySecret) {
      if (!signature) {
        throw new HttpsError('permission-denied', 'Missing required payment signature.');
      }
      const generatedSignature = crypto
        .createHmac('sha256', razorpaySecret)
        .update(`${orderId}|${paymentId}`)
        .digest('hex');

      if (generatedSignature !== signature) {
        throw new HttpsError('permission-denied', 'Invalid payment signature.');
      }
    }

    try {
      const paymentDoc = await db.collection('payments').doc(orderId).get();
      const amount = paymentDoc.data()?.amount || 0;

      const result = await processSuccessfulPayment({
        orderId,
        paymentId,
        signature: signature || 'client_verified',
        requestId,
        amount,
      });

      return result;
    } catch (err: any) {
      console.error('[Payments] Signature verification & ledger update failed:', err);
      throw new HttpsError('internal', err?.message || 'Payment settlement error.');
    }
  }
);

/**
 * HTTP Webhook: Receives Razorpay asynchronous webhook notifications
 * Validates HMAC webhook signature, prevents duplicate event replay,
 * and updates worker ledger atomically.
 */
export const handleRazorpayWebhook = onRequest(
  { cors: false },
  async (req, res) => {
    if (req.method !== 'POST') {
      res.status(405).send('Method Not Allowed');
      return;
    }

    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    const webhookSignature = req.headers['x-razorpay-signature'] as string;

    // 1. Verify Webhook Signature
    if (webhookSecret) {
      if (!webhookSignature) {
        console.error('[Webhook] Missing X-Razorpay-Signature header.');
        res.status(400).send('Missing signature');
        return;
      }

      const rawBody = (req as any).rawBody ? (req as any).rawBody.toString('utf8') : JSON.stringify(req.body);
      const expectedSignature = crypto
        .createHmac('sha256', webhookSecret)
        .update(rawBody)
        .digest('hex');

      if (expectedSignature !== webhookSignature) {
        console.error('[Webhook] Signature verification failed.');
        res.status(400).send('Invalid signature');
        return;
      }
    }

    const event = req.body;
    const eventId = event?.event_id || `${event?.event}_${event?.payload?.payment?.entity?.id}`;

    // 2. Idempotency Check via processedWebhooks collection
    const eventRef = db.collection('processedWebhooks').doc(eventId);
    const eventDoc = await eventRef.get();
    if (eventDoc.exists) {
      console.log(`[Webhook] Event ${eventId} already processed.`);
      res.status(200).json({ status: 'ok', message: 'Event already processed' });
      return;
    }

    try {
      // 3. Handle Supported Events: payment.captured or order.paid
      if (event?.event === 'payment.captured' || event?.event === 'order.paid') {
        const paymentEntity = event?.payload?.payment?.entity;
        const orderId = paymentEntity?.order_id;
        const paymentId = paymentEntity?.id;
        const amountInPaise = paymentEntity?.amount || 0;
        const amountInRupees = amountInPaise / 100;

        if (orderId && paymentId) {
          const paymentDoc = await db.collection('payments').doc(orderId).get();
          if (paymentDoc.exists) {
            const paymentData = paymentDoc.data();
            const requestId = paymentData?.requestId;

            await processSuccessfulPayment({
              orderId,
              paymentId,
              signature: webhookSignature || 'webhook',
              requestId,
              workerId: paymentData?.workerId,
              amount: amountInRupees || paymentData?.amount,
            });
          }
        }
      }

      // Record event processing for idempotency
      await eventRef.set({
        eventId,
        event: event?.event,
        processedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      res.status(200).json({ status: 'success' });
    } catch (err: any) {
      console.error('[Webhook] Error processing webhook event:', err);
      res.status(500).json({ status: 'error', message: err?.message });
    }
  }
);
