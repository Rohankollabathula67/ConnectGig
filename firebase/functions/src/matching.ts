/**
 * ConnectGig — Matching Engine Backend (§6.1, §6.2, §6.3)
 * Handles automatic request broadcasting, geohash proximity queries,
 * scheduled radius expansions, request timeout expirations,
 * and atomic transactions for job acceptance to prevent race conditions.
 */

import * as admin from 'firebase-admin';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import * as geofire from 'geofire-common';

// Initialize Admin SDK if not already initialized
if (admin.apps.length === 0) {
  admin.initializeApp();
}

const db = admin.firestore();
const messaging = admin.messaging();

/**
 * Helper: Safely prune an invalid or expired FCM token
 */
async function pruneInvalidToken(collectionName: 'users' | 'providers', docId: string, error: any) {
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
      console.warn(`[Matching Engine] Pruned dead FCM token for ${collectionName}/${docId}`);
    } catch (e) {
      console.error(`[Matching Engine] Error pruning token for ${collectionName}/${docId}:`, e);
    }
  }
}

/**
 * Helper: Query verified, online providers within a given radius using geohashes
 */
async function queryProvidersInRadius(
  center: [number, number],
  radiusInM: number,
  category: string
): Promise<admin.firestore.DocumentSnapshot[]> {
  const bounds = geofire.geohashQueryBounds(center, radiusInM);
  const promises = [];

  for (const b of bounds) {
    // Query nested currentLocation.geohash (standard for ConnectGig providers)
    const q = db
      .collection('providers')
      .orderBy('currentLocation.geohash')
      .startAt(b[0])
      .endAt(b[1]);
    promises.push(q.get());
  }

  const snapshots = await Promise.all(promises);
  const matchingDocs: admin.firestore.DocumentSnapshot[] = [];
  const seenIds = new Set<string>();

  for (const snap of snapshots) {
    for (const doc of snap.docs) {
      if (seenIds.has(doc.id)) continue;
      const data = doc.data();

      // Check category match in categories array, category string, or skills
      const categoryMatch =
        (Array.isArray(data.categories) &&
          data.categories.some((c: string) => c.toLowerCase() === category.toLowerCase())) ||
        (typeof data.category === 'string' &&
          data.category.toLowerCase() === category.toLowerCase()) ||
        (Array.isArray(data.skills) &&
          data.skills.some((s: string) => s.toLowerCase() === category.toLowerCase()));

      // Provider must be online, available, verified, and category-matched
      const isVerified = data.verificationStatus === 'verified' || data.isVerified === true;

      if (
        data.isOnline === true &&
        data.isAvailable === true &&
        isVerified &&
        categoryMatch
      ) {
        // Resolve coordinates
        const lat = data.currentLocation?.lat ?? data.latitude;
        const lng = data.currentLocation?.lng ?? data.longitude;

        if (typeof lat === 'number' && typeof lng === 'number') {
          const distanceInKm = geofire.distanceBetween(center, [lat, lng]);
          const distanceInM = distanceInKm * 1000;
          if (distanceInM <= radiusInM) {
            seenIds.add(doc.id);
            matchingDocs.push(doc);
          }
        }
      }
    }
  }

  return matchingDocs;
}

/**
 * §6.1 — Broadcast on request creation:
 * Firestore onCreate trigger on 'serviceRequests/{requestId}'
 */
export const broadcastOnRequestCreation = onDocumentCreated(
  'serviceRequests/{requestId}',
  async (event) => {
    const snap = event.data;
    if (!snap) return;

    const requestData = snap.data();
    const requestId = event.params.requestId;

    const category = requestData.category;
    const clientLoc = requestData.clientLocation; // { lat, lng }
    if (!clientLoc || typeof clientLoc.lat !== 'number' || typeof clientLoc.lng !== 'number') {
      console.warn(`[Matching Engine] Request ${requestId} missing coordinates.`);
      return;
    }

    const center: [number, number] = [clientLoc.lat, clientLoc.lng];
    const initialRadiusM = 8000; // Starting radius: 8km

    try {
      const nearbyProviders = await queryProvidersInRadius(center, initialRadiusM, category);
      const providerIds: string[] = [];

      for (const p of nearbyProviders) {
        providerIds.push(p.id);

        const token = p.data()?.fcmToken;
        if (token) {
          try {
            await messaging.send({
              token,
              notification: {
                title: 'New Job Request Nearby! ⚡',
                body: `Incoming ${category} request: "${requestData.description || 'Job details available'}"`,
              },
              data: {
                requestId,
                category: category || '',
                click_action: 'FLUTTER_NOTIFICATION_CLICK',
              },
            });
          } catch (sendErr: any) {
            console.error(`[Matching Engine] Failed to push to provider ${p.id}:`, sendErr);
            await pruneInvalidToken('providers', p.id, sendErr);
          }
        }
      }

      await snap.ref.update({
        broadcastedProviderIds: providerIds,
        currentRadiusKm: 8,
        lastBroadcastAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      console.log(`[Matching Engine] Broadcasted request ${requestId} to ${providerIds.length} verified providers.`);
    } catch (error) {
      console.error(`[Matching Engine] Error broadcasting request ${requestId}:`, error);
    }
  }
);

/**
 * §6.2 — Auto-expanding radius & request timeout handling:
 * Scheduled function running every 2 minutes
 */
export const expandRadiusQuery = onSchedule('*/2 * * * *', async () => {
  const activeRequestsQuery = db
    .collection('serviceRequests')
    .where('status', '==', 'searching');

  const snapshot = await activeRequestsQuery.get();
  console.log(`[Matching Engine] Checking radius expansion & timeouts for ${snapshot.size} active requests.`);

  const now = Date.now();
  const SEARCH_WINDOW_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes maximum search window

  const batchPromises = snapshot.docs.map(async (docSnap) => {
    const requestData = docSnap.data();
    const requestId = docSnap.id;
    const currentRadius = requestData.currentRadiusKm || 8;
    const clientLoc = requestData.clientLocation;
    const category = requestData.category;
    const broadcastedIds: string[] = requestData.broadcastedProviderIds || [];

    // Check request creation timestamp for timeout
    let createdAtMs = now;
    if (requestData.createdAt) {
      if (typeof requestData.createdAt.toMillis === 'function') {
        createdAtMs = requestData.createdAt.toMillis();
      } else if (requestData.createdAt instanceof Date) {
        createdAtMs = requestData.createdAt.getTime();
      } else {
        createdAtMs = new Date(requestData.createdAt).getTime();
      }
    }

    const isTimedOut = (now - createdAtMs) >= SEARCH_WINDOW_TIMEOUT_MS;

    // Timeout or max radius reached (20km)
    if (currentRadius >= 20 || isTimedOut) {
      console.log(`[Matching Engine] Request ${requestId} expired (maxRadiusReached=${currentRadius >= 20}, timedOut=${isTimedOut}).`);
      await docSnap.ref.update({
        status: 'expired',
        expiredAt: admin.firestore.FieldValue.serverTimestamp(),
        expirationReason: isTimedOut
          ? 'Search window timed out: no available providers accepted.'
          : 'Maximum radius of 20km reached without finding available providers.',
      });

      // Notify client that search timed out
      const clientDoc = await db.collection('users').doc(requestData.clientId).get();
      const clientToken = clientDoc.data()?.fcmToken;
      if (clientToken) {
        try {
          await messaging.send({
            token: clientToken,
            notification: {
              title: 'No Providers Available',
              body: `We could not find an available ${category || 'service'} provider right now. Please try again shortly.`,
            },
            data: { requestId, status: 'expired' },
          });
        } catch (e: any) {
          await pruneInvalidToken('users', requestData.clientId, e);
        }
      }
      return;
    }

    // Expand search radius by 4km
    const nextRadius = currentRadius + 4;
    const center: [number, number] = [clientLoc.lat, clientLoc.lng];

    try {
      const providers = await queryProvidersInRadius(center, nextRadius * 1000, category);
      const newProviderIds: string[] = [];

      for (const p of providers) {
        if (!broadcastedIds.includes(p.id)) {
          newProviderIds.push(p.id);

          const token = p.data()?.fcmToken;
          if (token) {
            try {
              await messaging.send({
                token,
                notification: {
                  title: 'New Job Request Nearby! ⚡',
                  body: `Incoming ${category} request: "${requestData.description || 'Job details available'}"`,
                },
                data: { requestId, category: category || '' },
              });
            } catch (sendErr: any) {
              await pruneInvalidToken('providers', p.id, sendErr);
            }
          }
        }
      }

      await docSnap.ref.update({
        currentRadiusKm: nextRadius,
        broadcastedProviderIds: [...broadcastedIds, ...newProviderIds],
        lastRadiusExpansionAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      console.log(`[Matching Engine] Expanded request ${requestId} to ${nextRadius}km. Added ${newProviderIds.length} new providers.`);
    } catch (error) {
      console.error(`[Matching Engine] Error expanding request ${requestId}:`, error);
    }
  });

  await Promise.all(batchPromises);
});

/**
 * §6.3 — Atomic Accept Callable Function:
 * Locks request document in transaction to prevent race conditions (double bookings).
 * Verifies authentication, worker ownership, availability, and active status.
 */
export const acceptRequestAtomic = onCall(async (request) => {
  // Authentication check
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'User must be authenticated to accept requests.');
  }

  const { requestId, providerId } = request.data;

  if (!requestId || !providerId) {
    throw new HttpsError('invalid-argument', 'Request ID and Provider ID are required.');
  }

  // Ensure caller is the worker accepting the request
  if (request.auth.uid !== providerId) {
    throw new HttpsError('permission-denied', 'You can only accept requests for your own verified account.');
  }

  const requestRef = db.collection('serviceRequests').doc(requestId);
  const providerRef = db.collection('providers').doc(providerId);

  try {
    const result = await db.runTransaction(async (transaction) => {
      const requestDoc = await transaction.get(requestRef);
      const providerDoc = await transaction.get(providerRef);

      if (!requestDoc.exists) {
        throw new HttpsError('not-found', 'Service request does not exist.');
      }
      if (!providerDoc.exists) {
        throw new HttpsError('not-found', 'Provider profile does not exist.');
      }

      const requestData = requestDoc.data();
      const providerData = providerDoc.data();

      // Guard 1: Enforce atomic status lock — job must still be searching
      if (requestData?.status !== 'searching' || requestData?.acceptedProviderId) {
        return {
          success: false,
          reason: 'This job has already been accepted by another provider or cancelled.',
        };
      }

      // Guard 2: Provider must be available and verified
      if (providerData?.isAvailable !== true || providerData?.isOnline !== true) {
        return {
          success: false,
          reason: 'You are currently marked as unavailable or offline.',
        };
      }

      if (providerData?.verificationStatus !== 'verified') {
        return {
          success: false,
          reason: 'Your provider profile must be verified before accepting jobs.',
        };
      }

      // Perform atomic updates across request and provider documents
      transaction.update(requestRef, {
        status: 'accepted',
        acceptedProviderId: providerId,
        acceptedAt: admin.firestore.FieldValue.serverTimestamp(),
        estimatedArrivalMins: 10,
      });

      transaction.update(providerRef, {
        isAvailable: false,
        activeRequestId: requestId,
        lastJobAcceptedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      return {
        success: true,
        message: 'Job successfully accepted and assigned.',
      };
    });

    return result;
  } catch (error: any) {
    console.error(`[Matching Engine] Transaction failed for request ${requestId}:`, error);
    if (error instanceof HttpsError) {
      throw error;
    }
    throw new HttpsError('internal', error?.message || 'Transaction error while accepting request.');
  }
});
