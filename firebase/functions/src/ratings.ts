/**
 * ConnectGig — Bidirectional Ratings Aggregator (§7.0)
 * Aggregates average star reviews on provider profiles when ratings change.
 * Uses atomic transactions and running sum/count (O(1)) instead of full collection scans.
 */

import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import * as admin from 'firebase-admin';

// Initialize Admin SDK if not already initialized
if (admin.apps.length === 0) {
  admin.initializeApp();
}

const db = admin.firestore();

/**
 * Recalculates average rating and total feedback counts on review additions/modifications.
 * Scalable O(1) atomic transactional update.
 */
export const aggregateProviderRatings = onDocumentWritten(
  'ratings/{ratingId}',
  async (event) => {
    const snap = event.data;
    if (!snap) return;

    const beforeSnap = snap.before;
    const afterSnap = snap.after;

    const isCreated = !beforeSnap.exists && afterSnap.exists;
    const isDeleted = beforeSnap.exists && !afterSnap.exists;
    const isUpdated = beforeSnap.exists && afterSnap.exists;

    const ratingData = afterSnap.exists ? afterSnap.data() : beforeSnap.data();
    if (!ratingData) return;

    // Support both providerId and targetUserId fields
    const providerId = ratingData.providerId || ratingData.targetUserId || ratingData.toUserId;
    if (!providerId) {
      console.warn('[Ratings Engine] Rating document missing providerId reference.');
      return;
    }

    // Ratings a provider writes about a client must not count toward the provider's own average.
    const authorId = ratingData.fromUid || ratingData.fromUserId;
    if (ratingData.role === 'worker' || (authorId && authorId === providerId)) {
      return;
    }

    const providerRef = db.collection('providers').doc(providerId);

    try {
      await db.runTransaction(async (transaction) => {
        const providerDoc = await transaction.get(providerRef);
        if (!providerDoc.exists) {
          console.warn(`[Ratings Engine] Provider ${providerId} does not exist.`);
          return;
        }

        const providerData = providerDoc.data() || {};
        let currentCount = Number(providerData.totalRatingsCount) || 0;
        let currentSum =
          Number(providerData.ratingSum) ||
          (providerData.avgRating ? Number(providerData.avgRating) * currentCount : 0);

        if (isCreated) {
          const newScore = Number(afterSnap.data()?.score || afterSnap.data()?.rating || 5);
          currentCount += 1;
          currentSum += newScore;
        } else if (isDeleted) {
          const oldScore = Number(beforeSnap.data()?.score || beforeSnap.data()?.rating || 5);
          currentCount = Math.max(0, currentCount - 1);
          currentSum = Math.max(0, currentSum - oldScore);
        } else if (isUpdated) {
          const oldScore = Number(beforeSnap.data()?.score || beforeSnap.data()?.rating || 5);
          const newScore = Number(afterSnap.data()?.score || afterSnap.data()?.rating || 5);
          currentSum = currentSum - oldScore + newScore;
        }

        const avgRating =
          currentCount > 0 ? parseFloat((currentSum / currentCount).toFixed(2)) : 5.0;

        transaction.update(providerRef, {
          avgRating,
          rating: avgRating,
          totalRatingsCount: currentCount,
          ratingSum: currentSum,
          lastRatingUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });

        console.log(
          `[Ratings Engine] Atomically updated provider ${providerId}: avgRating=${avgRating}, totalCount=${currentCount}.`
        );
      });
    } catch (error) {
      console.error(`[Ratings Engine] Failed to atomically aggregate ratings for provider ${providerId}:`, error);
    }
  }
);
