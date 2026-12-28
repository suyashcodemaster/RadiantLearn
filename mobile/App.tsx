import { DarkTheme, NavigationContainer, type Theme } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import type { Session } from '@supabase/supabase-js';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import type { Lecture, QualityOption } from '../shared/contracts';
import { clearAuthStorage, supabase } from './src/lib/supabase';
import { CourseScreen } from './src/screens/CourseScreen';
import { LoginScreen } from './src/screens/LoginScreen';
import { PlayerScreen } from './src/screens/PlayerScreen';
import { SettingsScreen } from './src/screens/SettingsScreen';

type RootStackParamList = {
  Login: undefined;
  Course: undefined;
  Player: {
    lecture: Lecture;
    quality: QualityOption;
    isLocal: boolean;
    localUri?: string;
  };
  Settings: undefined;
};

const Stack = createNativeStackNavigator<RootStackParamList>();

const APP_THEME: Theme = {
  ...DarkTheme,
  colors: {
    ...DarkTheme.colors,
    background: '#0F172A',
    card: '#0F172A',
    border: '#1E293B',
    text: '#F8FAFC',
    primary: '#38BDF8',
  },
};

export default function App(): React.JSX.Element {
  const [authReady, setAuthReady] = useState(false);
  const [session, setSession] = useState<Session | null>(null);
  const [isAppUnlocked, setIsAppUnlocked] = useState(false);
  const [courseRefreshKey, setCourseRefreshKey] = useState(0);

  useEffect(() => {
    let active = true;

    void (async () => {
      try {
        const { data, error } = await supabase.auth.getSession();
        if (error) {
          console.warn('Failed to hydrate Supabase session:', error);
        }
        if (!active) return;
        setSession(data.session);
        setIsAppUnlocked(data.session !== null);
      } catch (err) {
        console.warn('Unexpected error hydrating auth session:', err);
        if (!active) return;
        setSession(null);
        setIsAppUnlocked(false);
      } finally {
        if (active) {
          setAuthReady(true);
        }
      }
    })();

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      if (!active) return;
      setSession(nextSession);
      // Wait for LoginScreen.onLoggedIn before unlocking so x-claim-session finishes first.
      if (!nextSession) {
        setIsAppUnlocked(false);
      }
    });

    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, []);

  const handleLoggedIn = useCallback(async (): Promise<void> => {
    const { data, error } = await supabase.auth.getSession();
    if (error) {
      console.warn('Failed to reload session after login:', error);
    }
    setSession(data.session);
    if (data.session) {
      setIsAppUnlocked(true);
    }
  }, []);

  const handleLoggedOut = useCallback((): void => {
    setIsAppUnlocked(false);
    setSession(null);
  }, []);

  const handleSessionConflict = useCallback(async (): Promise<void> => {
    try {
      const { error } = await supabase.auth.signOut({ scope: 'local' });
      if (error) {
        console.warn('Local signOut warning on session conflict:', error);
      }
    } catch (err) {
      console.warn('Local signOut failed on session conflict:', err);
    }

    try {
      await clearAuthStorage();
    } catch (err) {
      console.warn('clearAuthStorage failed on session conflict:', err);
    }

    setIsAppUnlocked(false);
    setSession(null);
  }, []);

  if (!authReady) {
    return (
      <SafeAreaProvider>
        <View style={styles.loadingContainer}>
          <ActivityIndicator size="large" color="#38BDF8" />
          <Text style={styles.loadingText}>Loading RadiantLearn...</Text>
          <StatusBar style="light" />
        </View>
      </SafeAreaProvider>
    );
  }

  return (
    <SafeAreaProvider>
      <NavigationContainer theme={APP_THEME}>
        <Stack.Navigator
          screenOptions={{
            headerShown: false,
            contentStyle: { backgroundColor: '#0F172A' },
          }}
        >
          {!session || !isAppUnlocked ? (
            <Stack.Screen name="Login">
              {() => (
                <LoginScreen
                  onLoggedIn={() => {
                    void handleLoggedIn();
                  }}
                />
              )}
            </Stack.Screen>
          ) : (
            <>
              <Stack.Screen name="Course">
                {({ navigation }) => (
                  <CourseScreen
                    key={courseRefreshKey}
                    onPlayLecture={(lecture, quality, isLocal, localUri) => {
                      navigation.navigate('Player', {
                        lecture,
                        quality,
                        isLocal,
                        localUri,
                      });
                    }}
                    onOpenSettings={() => {
                      navigation.navigate('Settings');
                    }}
                    onSessionConflict={() => {
                      void handleSessionConflict();
                    }}
                  />
                )}
              </Stack.Screen>

              <Stack.Screen name="Player">
                {({ navigation, route }) => (
                  <PlayerScreen
                    lecture={route.params.lecture}
                    initialQuality={route.params.quality}
                    initialIsLocal={route.params.isLocal}
                    initialLocalUri={route.params.localUri}
                    userEmail={session.user.email ?? ''}
                    onBack={() => {
                      navigation.goBack();
                    }}
                    onSessionConflict={() => {
                      void handleSessionConflict();
                    }}
                    onSubscriptionExpired={() => {
                      setCourseRefreshKey((prev) => prev + 1);
                      navigation.goBack();
                    }}
                  />
                )}
              </Stack.Screen>

              <Stack.Screen name="Settings">
                {({ navigation }) => (
                  <SettingsScreen
                    onBack={() => {
                      navigation.goBack();
                    }}
                    onLoggedOut={handleLoggedOut}
                  />
                )}
              </Stack.Screen>
            </>
          )}
        </Stack.Navigator>
      </NavigationContainer>
      <StatusBar style="light" />
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  loadingContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#0F172A',
    gap: 12,
  },
  loadingText: {
    fontSize: 14,
    color: '#94A3B8',
  },
});
