/**
 * ConnectGig — Notifications Triggers Backend (§6.4)
 * Triggers push notifications on document changes (e.g. status updates).
 * Includes automatic pruning of invalid/unregistered FCM push tokens.
 */

import { onDocumentUpdated } from 'firebase-functions/v2/firestore';
import * as admin from 'firebase-admin';

// Initialize Admin SDK if not already initialized
if (admin.apps.length === 0) {
  admin.initializeApp();
}

const db = admin.firestore();
const messaging = admin.messaging();

/**
 * Helper to prune invalid/unregistered FCM tokens automatically
 */
async function pruneTokenIfInvalid(
  collectionName: 'users' | 'providers',
  docId: string,
  error: any
) {
  const errCode = error?.code || error?.errorInfo?.code;
  if (
    errCode === 'messaging/registration-token-not-registered' ||
    errCode === 'messaging/invalid-registration-token' ||
    errCode === 'messaging/invalid-argument'
  ) {
    try {
      await db.collection(collectionName).doc(docId).update({
        fcmToken: admin.firestore.FieldValue.delete(),
      });
      console.warn(`[Notifications] Pruned invalid FCM token for ${collectionName}/${docId}`);
    } catch (e) {
      console.error(`[Notifications] Failed to prune token for ${collectionName}/${docId}:`, e);
    }
  }
}

/**
 * Helper to fetch a client FCM token
 */
async function getClientToken(clientId: string): Promise<string | null> {
  const docSnap = await db.collection('users').doc(clientId).get();
  return docSnap.data()?.fcmToken || null;
}

/**
 * Helper to fetch a provider FCM token
 */
async function getProviderToken(providerId: string): Promise<string | null> {
  const docSnap = await db.collection('providers').doc(providerId).get();
  return docSnap.data()?.fcmToken || null;
}

/**
 * Helper to send message with automatic token validation & pruning
 */
async function sendNotification(
  collectionName: 'users' | 'providers',
  recipientId: string,
  token: string,
  title: string,
  body: string,
  data: Record<string, string> = {}
) {
  try {
    await messaging.send({
      token,
      notification: { title, body },
      data,
    });
  } catch (err: any) {
    console.error(`[Notifications] Send failed to ${collectionName}/${recipientId}:`, err);
    await pruneTokenIfInvalid(collectionName, recipientId, err);
  }
}

/**
 * Firestore update trigger: monitors serviceRequests status changes
 * to send instant notifications and maintain provider activity states.
 */
export const onServiceRequestUpdated = onDocumentUpdated(
  'serviceRequests/{requestId}',
  async (event) => {
    const change = event.data;
    if (!change) return;

    const oldData = change.before.data();
    const newData = change.after.data();
    const requestId = event.params.requestId;

    if (!oldData || !newData) return;

    // Trigger only on status changes
    if (oldData.status === newData.status) return;

    const clientId = newData.clientId;
    const providerId = newData.acceptedProviderId;
    const category = newData.category || 'Service';

    try {
      if (newData.status === 'accepted') {
        // Worker accepted -> Notify Client
        if (clientId) {
          const token = await getClientToken(clientId);
          if (token) {
            await sendNotification(
              'users',
              clientId,
              token,
              'Worker Found! ⚡',
              `Your request for ${category} has been accepted. Professional is en route.`,
              { requestId, status: 'accepted' }
            );
          }
        }
      } else if (newData.status === 'completed') {
        // Release provider availability lock
        if (providerId) {
          try {
            await db.collection('providers').doc(providerId).set(
              {
                isAvailable: true,
                activeRequestId: admin.firestore.FieldValue.delete(),
                lastCompletedJobAt: admin.firestore.FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
          } catch (statErr) {
            console.error(`[Notifications] Failed to update availability for provider ${providerId}:`, statErr);
          }
        }

        // Job Completed -> Notify Client
        if (clientId) {
          const token = await getClientToken(clientId);
          if (token) {
            await sendNotification(
              'users',
              clientId,
              token,
              'Service Completed! ✅',
              `Your ${category} service has been marked completed. Thank you!`,
              { requestId, status: 'completed' }
            );
          }
        }
      } else if (newData.status === 'cancelled') {
        // Release provider availability lock if one was assigned
        if (providerId) {
          try {
            await db.collection('providers').doc(providerId).set(
              {
                isAvailable: true,
                activeRequestId: admin.firestore.FieldValue.delete(),
              },
              { merge: true }
            );
          } catch (e) {
            console.error(`[Notifications] Failed to reset provider ${providerId} on cancellation:`, e);
          }
        }

        // Notify client
        if (clientId) {
          const clientToken = await getClientToken(clientId);
          if (clientToken) {
            await sendNotification(
              'users',
              clientId,
              clientToken,
              'Request Cancelled ❌',
              `Your ${category} request has been cancelled.`,
              { requestId, status: 'cancelled' }
            );
          }
        }

        // Notify provider
        if (providerId) {
          const providerToken = await getProviderToken(providerId);
          if (providerToken) {
            await sendNotification(
              'providers',
              providerId,
              providerToken,
              'Job Cancelled ❌',
              `The client has cancelled the ${category} booking.`,
              { requestId, status: 'cancelled' }
            );
          }
        }
      }
    } catch (error) {
      console.error(`[Notifications] Error handling update for request ${requestId}:`, error);
    }
  }
);
