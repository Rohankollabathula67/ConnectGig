/**
 * ConnectGig — Razorpay Payment Gateway Service (§5.1, §3.5)
 * Handles client billing, invoice generation, and transaction confirmation.
 * Uses Razorpay through Cloud Functions when Firebase is enabled; simulated only in offline demo mode.
 */

import { Alert } from 'react-native';
import { formatCurrency } from '../utils/currency';
import { IS_FIREBASE_ENABLED, functions } from './firebase';
import { httpsCallable } from 'firebase/functions';

export interface PaymentDetails {
  requestId: string;
  amount: number;
  clientName: string;
  clientEmail?: string;
  clientPhone: string;
}

interface RazorpayCheckoutResult {
  orderId: string;
  paymentId: string;
  signature: string;
}

/**
 * Opens Razorpay Checkout for a backend-created order and resolves with
 * razorpay_order_id / razorpay_payment_id / razorpay_signature.
 * Not wired up yet: it needs the Razorpay React Native SDK (react-native-razorpay)
 * in a development build. Until then real payments are refused instead of faked.
 */
async function openRazorpayCheckout(
  _order: { orderId: string; amountInPaise: number; currency: string; keyId: string },
  _details: PaymentDetails
): Promise<RazorpayCheckoutResult> {
  throw new Error('Online payments are not available in this build yet.');
}

export const paymentsService = {
  /**
   * Initialize and process a checkout order
   */
  async processPayment(details: PaymentDetails): Promise<{ success: boolean; transactionId?: string; error?: string }> {
    console.log(`[Payments] Initiating checkout order for request ${details.requestId} (Amount: ${formatCurrency(details.amount)})`);

    if (IS_FIREBASE_ENABLED) {
      try {
        // 1. Create a real Razorpay order on the backend (amount is taken from the request document)
        const createOrderFn = httpsCallable<
          { requestId: string; amount: number },
          { orderId: string; amount: number; amountInPaise: number; currency: string; keyId: string }
        >(functions, 'createPaymentOrder');
        const { data: order } = await createOrderFn({
          requestId: details.requestId,
          amount: details.amount,
        });

        // 2. Open Razorpay Checkout to collect the payment.
        const checkout = await openRazorpayCheckout(order, details);

        // 3. Have the backend verify Razorpay's signature and settle the payment.
        const verifyPaymentFn = httpsCallable<
          { orderId: string; paymentId: string; signature: string; requestId: string },
          { success: boolean; message: string }
        >(functions, 'verifyPaymentSignature');

        await verifyPaymentFn({
          orderId: checkout.orderId,
          paymentId: checkout.paymentId,
          signature: checkout.signature,
          requestId: details.requestId,
        });

        Alert.alert(
          'Payment Successful',
          `Thank you! Your payment of ${formatCurrency(order.amount)} has been verified.\nTransaction ID: ${checkout.paymentId}`
        );

        return { success: true, transactionId: checkout.paymentId };
      } catch (err: any) {
        // Never report success when the real payment did not go through.
        console.error('[Payments] Backend payment error:', err);
        const message = err?.message || 'Payment could not be completed.';
        Alert.alert('Payment Failed', message);
        return { success: false, error: message };
      }
    }

    // Simulated mode for offline demo only (Firebase disabled)
    return new Promise((resolve) => {
      setTimeout(() => {
        const isSuccessful = Math.random() < 0.95;

        if (isSuccessful) {
          const transactionId = `pay_tx_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
          console.log(`[Payments] Payment succeeded. TxID: ${transactionId}`);

          Alert.alert(
            'Payment Successful',
            `Thank you! Your payment of ${formatCurrency(details.amount)} has been verified.\nTransaction ID: ${transactionId}`
          );

          resolve({ success: true, transactionId });
        } else {
          console.warn('[Payments] Payment failed or cancelled by user.');

          Alert.alert(
            'Payment Declined',
            'The transaction was declined by the issuer or cancelled. Please try again.'
          );

          resolve({ success: false, error: 'Payment authorization failed.' });
        }
      }, 1500);
    });
  },
};

