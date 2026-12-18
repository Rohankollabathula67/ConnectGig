import React, { useEffect } from 'react';
import { router, Stack } from 'expo-router';
import { useAuthStore } from '../../store/authStore';

export default function AuthLayout() {
  const { user, isAuthenticated, ready } = useAuthStore();

  useEffect(() => {
    if (ready && isAuthenticated && user) {
      if (user.isNewUser) {
        router.replace('/(auth)/register');
      } else if (user.role === 'provider') {
        if (user.verificationStatus && user.verificationStatus !== 'verified') {
          router.replace('/verification-status');
        } else {
          router.replace('/(worker)/dashboard');
        }
      } else {
        router.replace('/(client)/home');
      }
    }
  }, [ready, isAuthenticated, user]);

  return (
    <Stack screenOptions={{ headerShown: false, animation: 'slide_from_right' }}>
      <Stack.Screen name="onboarding" />
      <Stack.Screen name="login" />
      <Stack.Screen name="register" options={{ animation: 'slide_from_bottom' }} />
    </Stack>
  );
}
