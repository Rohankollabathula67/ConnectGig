/**
 * ConnectGig — Live Job Tracking Screen (§3.8, §2.1)
 * Integrates CustomMapView showing real-time GPS user position,
 * worker position, and the routing polyline connecting them.
 * Adapts dynamically for Client and Worker roles with throttled GPS streaming.
 */

import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View, Alert, Image, Linking, ActivityIndicator } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { safeGoBack } from '../utils/navigation';
import {
  ChevronLeft,
  Phone,
  MessageCircle,
  Languages,
  HelpCircle,
  Clock,
  CreditCard,
  CheckCircle,
  MapPin,
} from 'lucide-react-native';
import { Colors } from '../constants/colors';
import { Spacing, Radii, Shadows } from '../constants/spacing';
import { Typography } from '../constants/typography';
import { Avatar } from '../components/ui/Avatar';
import { Badge } from '../components/ui/Badge';
import { Card } from '../components/ui/Card';
import CustomMapView from '../components/MapView';
import { useLocation } from '../hooks/useLocation';
import { useAuthStore } from '../store/authStore';
import { useRequestStore } from '../store/requestStore';
import { useLocationStore } from '../store/locationStore';
import { paymentsService } from '../services/payments';
import { analyticsService } from '../services/analytics';
import { firestoreService } from '../services/firestore';
import { formatCurrency } from '../utils/currency';

export default function JobTrackingScreen() {
  const { location, startWatchingLocation, syncWorkerLocationThrottled } = useLocation();
  const user = useAuthStore((state) => state.user);
  const isWorker = user?.role === 'provider';

  const { 
    activeRequest, 
    subscribeToActiveRequest, 
    unsubscribeFromActiveRequest, 
    completeRequest 
  } = useRequestStore();

  const { 
    userLocation, 
    setUserLocation, 
    workerLocation, 
    setWorkerLocation,
    startSimulatedTracking, 
    stopTracking 
  } = useLocationStore();

  const [paying, setPaying] = useState(false);
  const [updatingStatus, setUpdatingStatus] = useState(false);

  const providerName = activeRequest?.acceptedProviderId ? 'Marcus Rivera' : 'Service Pro';
  const providerRating = 4.9;
  const estimatedArrivalMins = 8;

  // 1. Set initial GPS location
  useEffect(() => {
    if (location) {
      if (isWorker) {
        setWorkerLocation(location);
      } else {
        setUserLocation(location);
      }
    }
  }, [location, isWorker]);

  // 2. Subscribe to active request based on role with clean unmount
  useEffect(() => {
    if (!user?.uid) return;
    const role = isWorker ? 'worker' : 'client';
    subscribeToActiveRequest(user.uid, role);

    return () => {
      unsubscribeFromActiveRequest();
      stopTracking();
    };
  }, [user?.uid, isWorker]);

  // 3. Worker GPS: Watch position with throttling and sync to Firestore
  useEffect(() => {
    if (!isWorker || !user?.uid) return;

    let cleanupWatcher: (() => void) | null = null;
    startWatchingLocation((coords) => {
      setWorkerLocation(coords);
      syncWorkerLocationThrottled(user.uid, coords, activeRequest?.requestId);
    }, 15).then((cleaner) => {
      cleanupWatcher = cleaner;
    });

    return () => {
      if (cleanupWatcher) cleanupWatcher();
    };
  }, [isWorker, user?.uid, activeRequest?.requestId]);

  // 4. Client GPS: Listen to live worker coordinates from active request
  useEffect(() => {
    if (!isWorker && activeRequest) {
      const anyReq = activeRequest as any;
      if (anyReq.workerLocation?.lat && anyReq.workerLocation?.lng) {
        setWorkerLocation({
          latitude: anyReq.workerLocation.lat,
          longitude: anyReq.workerLocation.lng,
        });
      } else if (activeRequest.status === 'accepted' && location) {
        // Fallback simulated tracking for local testing
        const startCoords = {
          latitude: location.latitude + 0.005,
          longitude: location.longitude + 0.004,
        };
        const stopSim = startSimulatedTracking(startCoords);
        return () => stopSim();
      }
    }
  }, [isWorker, (activeRequest as any)?.workerLocation, activeRequest?.status, location]);

  // 5. Worker Status Progression Handlers
  const handleWorkerProgress = async (nextStatus: 'in_progress' | 'completed') => {
    if (!activeRequest) return;
    setUpdatingStatus(true);
    try {
      await firestoreService.updateRequestStatus(activeRequest.requestId, nextStatus);
      if (nextStatus === 'completed') {
        router.replace({
          pathname: '/rating',
          params: {
            requestId: activeRequest.requestId,
            targetUserId: activeRequest.clientId,
            targetName: 'Client',
            role: 'worker',
          },
        });
      }
    } catch (e: any) {
      Alert.alert('Status Error', e?.message || 'Could not update status.');
    } finally {
      setUpdatingStatus(false);
    }
  };

  // 6. Client Payment & Completion Handler
  const handlePayAndComplete = () => {
    if (!activeRequest) return;
    const amount = activeRequest.estimatedCost || 450;

    Alert.alert(
      "Complete & Pay",
      `Total amount due: ${formatCurrency(amount)}\nProceed with secure payment to ${providerName}?`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: `Pay ${formatCurrency(amount)}`,
          onPress: async () => {
            setPaying(true);
            try {
              const result = await paymentsService.processPayment({
                requestId: activeRequest.requestId,
                amount,
                clientName: user?.displayName || 'Client',
                clientPhone: user?.phoneNumber || '+91 9876543210',
              });

              if (result.success) {
                analyticsService.logPaymentSuccess(activeRequest.requestId, amount);
                await completeRequest(activeRequest.requestId);
                router.replace({
                  pathname: '/rating',
                  params: {
                    requestId: activeRequest.requestId,
                    targetUserId: activeRequest.acceptedProviderId || 'mock-worker-uid',
                    targetName: providerName,
                    role: 'client',
                  },
                });
              }
            } catch (err: any) {
              Alert.alert('Payment Error', err?.message || 'Payment could not be processed.');
            } finally {
              setPaying(false);
            }
          },
        },
      ]
    );
  };

  const clientAddress = activeRequest?.clientLocation?.address || 'Indiranagar 100ft Rd, Bengaluru';

  return (
    <View style={styles.container}>
      {/* Top bar */}
      <SafeAreaView edges={['top']} style={styles.topBar}>
        <View style={styles.headerRow}>
          <Pressable onPress={() => safeGoBack()} style={styles.backBtn}>
            <ChevronLeft size={24} color={Colors.textPrimary} strokeWidth={2} />
          </Pressable>
          <View style={styles.headerCenter}>
            <Text style={styles.jobStatusLabel}>
              {isWorker ? 'ACTIVE WORKER NAVIGATION' : 'JOB TRACKING STATUS'}
            </Text>
          </View>
          <Pressable onPress={() => router.push('/help-support')}>
            <HelpCircle size={22} color={Colors.textMuted} strokeWidth={2} />
          </Pressable>
        </View>

        {/* Status / ETA Banner */}
        <View style={styles.etaBanner}>
          <Clock size={14} color={Colors.textWhite} strokeWidth={2} />
          <Text style={styles.etaText}>
            {activeRequest?.status === 'in_progress'
              ? 'Job In Progress · Service Active'
              : isWorker
              ? 'En Route to Client Location'
              : `Arriving in ${estimatedArrivalMins} mins · Professional Assigned`}
          </Text>
        </View>
      </SafeAreaView>

      {/* Real-time Map with Route */}
      <View style={styles.mapArea}>
        <CustomMapView
          origin={userLocation || undefined}
          destination={workerLocation || undefined}
          showRoute={true}
          style={StyleSheet.absoluteFill}
        />
      </View>

      {/* Dynamic Bottom Card */}
      <View style={styles.bottomSection}>
        <Card variant="elevated" padding="xl">
          {isWorker ? (
            // Worker View: Client details & status actions
            <>
              <View style={styles.workerRow}>
                <Avatar name="Client" size="lg" />
                <View style={styles.workerInfo}>
                  <Text style={styles.workerName}>Client: {activeRequest?.description || 'Service Client'}</Text>
                  <View style={styles.workerMeta}>
                    <Badge type="verified" label={activeRequest?.category || 'Service'} />
                  </View>
                  <View style={styles.addressRow}>
                    <MapPin size={14} color={Colors.textMuted} />
                    <Text style={styles.addressText} numberOfLines={1}>{clientAddress}</Text>
                  </View>
                </View>
              </View>

              {activeRequest?.problemImageUrl && (
                <View style={styles.problemPreviewRow}>
                  <Text style={styles.problemPreviewLabel}>Attached Issue Photo:</Text>
                  <Image source={{ uri: activeRequest.problemImageUrl }} style={styles.problemPreviewThumb} />
                </View>
              )}

              {/* Action Buttons */}
              <View style={styles.actionRow}>
                <Pressable
                  style={styles.actionBtn}
                  onPress={() => Linking.openURL('tel:+919876543210').catch(() => Alert.alert('Call', 'Unable to initiate call.'))}
                >
                  <Phone size={18} color={Colors.primary} strokeWidth={2} />
                  <Text style={styles.actionText}>Call Client</Text>
                </Pressable>
                <Pressable
                  style={styles.actionBtn}
                  onPress={() =>
                    router.push({
                      pathname: '/chat/[id]',
                      params: {
                        id: activeRequest?.requestId || 'mock-request-id',
                        name: 'Client',
                        providerId: user?.uid || 'mock-worker-uid',
                      },
                    })
                  }
                >
                  <MessageCircle size={18} color={Colors.primary} strokeWidth={2} />
                  <Text style={styles.actionText}>Chat</Text>
                </Pressable>
              </View>

              {/* Status Update Button */}
              {activeRequest?.status === 'accepted' ? (
                <Pressable
                  style={[styles.primaryActionBtn, updatingStatus && styles.btnDisabled]}
                  disabled={updatingStatus}
                  onPress={() => handleWorkerProgress('in_progress')}
                >
                  {updatingStatus ? (
                    <ActivityIndicator size="small" color="#fff" />
                  ) : (
                    <CheckCircle size={18} color="#fff" strokeWidth={2} />
                  )}
                  <Text style={styles.primaryActionText}>I Have Arrived (Start Service)</Text>
                </Pressable>
              ) : (
                <Pressable
                  style={[styles.primaryActionBtn, styles.completeBtn, updatingStatus && styles.btnDisabled]}
                  disabled={updatingStatus}
                  onPress={() => handleWorkerProgress('completed')}
                >
                  {updatingStatus ? (
                    <ActivityIndicator size="small" color="#fff" />
                  ) : (
                    <CheckCircle size={18} color="#fff" strokeWidth={2} />
                  )}
                  <Text style={styles.primaryActionText}>Mark Service Completed</Text>
                </Pressable>
              )}
            </>
          ) : (
            // Client View: Worker details & payment action
            <>
              <View style={styles.workerRow}>
                <Avatar name={providerName} size="lg" />
                <View style={styles.workerInfo}>
                  <Text style={styles.workerName}>{providerName}</Text>
                  <View style={styles.workerMeta}>
                    <Badge type="verified" label="Certified Pro" />
                  </View>
                  <Text style={styles.vehicleInfo}>White E-Scooter</Text>
                  <View style={styles.ratingRow}>
                    <Text style={styles.ratingText}>★ {providerRating}</Text>
                    <Text style={styles.jobsCount}>(148 jobs)</Text>
                  </View>
                </View>
              </View>

              {activeRequest?.problemImageUrl && (
                <View style={styles.problemPreviewRow}>
                  <Text style={styles.problemPreviewLabel}>Attached Issue Photo:</Text>
                  <Image source={{ uri: activeRequest.problemImageUrl }} style={styles.problemPreviewThumb} />
                </View>
              )}

              {/* Action buttons */}
              <View style={styles.actionRow}>
                <Pressable
                  style={styles.actionBtn}
                  onPress={() => Linking.openURL('tel:+919876543210').catch(() => Alert.alert('Call', 'Unable to initiate call.'))}
                >
                  <Phone size={18} color={Colors.primary} strokeWidth={2} />
                  <Text style={styles.actionText}>Call Pro</Text>
                </Pressable>
                <Pressable
                  style={styles.actionBtn}
                  onPress={() =>
                    router.push({
                      pathname: '/chat/[id]',
                      params: {
                        id: activeRequest?.requestId || 'mock-request-id',
                        name: providerName,
                        providerId: activeRequest?.acceptedProviderId || 'mock-worker-uid',
                      },
                    })
                  }
                >
                  <MessageCircle size={18} color={Colors.primary} strokeWidth={2} />
                  <Text style={styles.actionText}>Chat</Text>
                </Pressable>
              </View>

              {/* Pay & Complete Action Button */}
              <Pressable
                style={[styles.primaryActionBtn, paying && styles.btnDisabled]}
                disabled={paying}
                onPress={handlePayAndComplete}
              >
                {paying ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <CreditCard size={18} color="#fff" strokeWidth={2} />
                )}
                <Text style={styles.primaryActionText}>
                  {paying ? 'Processing Payment…' : `Pay & Complete (${formatCurrency(activeRequest?.estimatedCost || 450)})`}
                </Text>
              </Pressable>

              <View style={styles.translationRow}>
                <Languages size={16} color={Colors.primary} strokeWidth={2} />
                <Text style={styles.translationText}>AI LIVE TRANSLATION ACTIVE</Text>
              </View>
            </>
          )}
        </Card>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  problemPreviewRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: Spacing.md,
    paddingTop: Spacing.md,
    borderTopWidth: 1,
    borderTopColor: Colors.divider,
  },
  problemPreviewLabel: {
    ...Typography.caption,
    color: Colors.textSecondary,
    fontWeight: '600',
  },
  problemPreviewThumb: {
    width: 50,
    height: 50,
    borderRadius: Radii.sm,
    resizeMode: 'cover',
    backgroundColor: Colors.inputBg,
  },
  topBar: { backgroundColor: Colors.background, zIndex: 10 },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: Spacing.screenPadding, paddingVertical: Spacing.sm },
  backBtn: { width: 40, height: 40, justifyContent: 'center' },
  headerCenter: { alignItems: 'center' },
  jobStatusLabel: { ...Typography.overline, color: Colors.textMuted, letterSpacing: 1.5 },
  etaBanner: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, backgroundColor: Colors.success, paddingVertical: 10, marginHorizontal: Spacing.screenPadding, borderRadius: Radii.sm, marginBottom: Spacing.md },
  etaText: { ...Typography.body2SemiBold, color: Colors.textWhite },
  mapArea: { flex: 1 },
  bottomSection: { paddingHorizontal: Spacing.screenPadding, paddingBottom: Spacing.xxxl },
  workerRow: { flexDirection: 'row', gap: Spacing.md, marginBottom: Spacing.lg },
  workerInfo: { flex: 1, gap: 4 },
  workerName: { ...Typography.title3, color: Colors.textPrimary },
  workerMeta: { flexDirection: 'row' },
  vehicleInfo: { ...Typography.caption, color: Colors.textMuted },
  addressRow: { flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 4 },
  addressText: { ...Typography.caption, color: Colors.textSecondary, flex: 1 },
  ratingRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  ratingText: { ...Typography.caption, color: Colors.star, fontWeight: '700' },
  jobsCount: { ...Typography.caption, color: Colors.textMuted },
  actionRow: { flexDirection: 'row', gap: Spacing.md, marginBottom: Spacing.md },
  actionBtn: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 12, borderRadius: Radii.button, borderWidth: 1, borderColor: Colors.inputBorder },
  actionText: { ...Typography.body2SemiBold, color: Colors.primary },
  translationRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingVertical: 12, backgroundColor: Colors.primaryBg10, borderRadius: Radii.button },
  translationText: { ...Typography.overline, color: Colors.primary, letterSpacing: 1 },
  primaryActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: Colors.primary,
    paddingVertical: 14,
    borderRadius: Radii.button,
    marginBottom: Spacing.md,
    ...Shadows.button,
  },
  completeBtn: {
    backgroundColor: Colors.success,
  },
  primaryActionText: {
    ...Typography.body2SemiBold,
    color: Colors.textWhite,
    fontWeight: '700',
  },
  btnDisabled: {
    opacity: 0.6,
  },
});
