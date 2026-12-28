import { useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ApiError, fetchLectures, refreshOfflineLease } from '../lib/api';
import { ensureUserEncryptionKey, getSettings, saveCachedLectures, saveOfflineLease } from '../lib/storage';
import { supabase } from '../lib/supabase';

export interface LoginScreenProps {
  onLoggedIn: () => void;
}

export function LoginScreen({ onLoggedIn }: LoginScreenProps): React.JSX.Element {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [subscriptionExpired, setSubscriptionExpired] = useState(false);
  const submittingRef = useRef(false);

  const handleSignIn = async (): Promise<void> => {
    if (submittingRef.current) return;
    const trimmedEmail = email.trim();
    if (!trimmedEmail || !password) {
      setSubscriptionExpired(false);
      setErrorMessage('Please enter both your email and password.');
      return;
    }

    submittingRef.current = true;
    setLoading(true);
    setErrorMessage(null);
    setSubscriptionExpired(false);

    try {
      const { error: authError } = await supabase.auth.signInWithPassword({ email: trimmedEmail, password });
      if (authError) {
        setErrorMessage(authError.message || 'Sign-in failed. Please check your credentials.');
        return;
      }

      await ensureUserEncryptionKey();
      // Claim this device as the single active session and verify subscription status.
      const lecturesRes = await fetchLectures(true);
      await saveCachedLectures(lecturesRes.lectures);

      try {
        const settings = await getSettings();
        const leaseRes = await refreshOfflineLease(
          settings.demoLeaseMinutes ? { demoLeaseMinutes: settings.demoLeaseMinutes } : undefined,
        );
        await saveOfflineLease(leaseRes.lease);
      } catch (leaseErr) {
        console.warn('Initial offline lease refresh failed:', leaseErr);
      }

      onLoggedIn();
    } catch (err) {
      if (err instanceof ApiError && err.status === 403 && err.code === 'SUBSCRIPTION_EXPIRED') {
        setSubscriptionExpired(true);
        setErrorMessage('Your subscription has expired. Please renew your RadiantLearn plan to unlock lectures.');
      } else {
        setErrorMessage(err instanceof Error ? err.message : 'Unable to sign in right now. Please try again.');
      }
    } finally {
      submittingRef.current = false;
      setLoading(false);
    }
  };

  return (
    <SafeAreaView style={s.safe} edges={['top', 'bottom']}>
      <KeyboardAvoidingView style={s.container} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <View style={s.brand}>
          <Text style={s.brandTitle}>RadiantLearn</Text>
          <Text style={s.brandSub}>Offline-first study player with protected access</Text>
        </View>

        <View style={s.card}>
          <Text style={s.cardTitle}>Sign In</Text>
          <Text style={s.cardHint}>Signing in activates this device as your single active learning device.</Text>

          {errorMessage ? (
            <View style={[s.banner, subscriptionExpired ? s.bannerWarn : s.bannerErr]}>
              {subscriptionExpired ? <Text style={s.warnTitle}>Subscription Expired</Text> : null}
              <Text style={subscriptionExpired ? s.warnText : s.errText}>{errorMessage}</Text>
            </View>
          ) : null}

          <View style={s.field}>
            <Text style={s.label}>Email</Text>
            <TextInput
              style={s.input}
              value={email}
              onChangeText={setEmail}
              placeholder="student@example.com"
              placeholderTextColor="#64748B"
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              editable={!loading}
              returnKeyType="next"
            />
          </View>

          <View style={s.field}>
            <Text style={s.label}>Password</Text>
            <TextInput
              style={s.input}
              value={password}
              onChangeText={setPassword}
              placeholder="Enter password"
              placeholderTextColor="#64748B"
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
              editable={!loading}
              returnKeyType="done"
              onSubmitEditing={() => { void handleSignIn(); }}
            />
          </View>

          <TouchableOpacity
            style={[s.btn, loading && s.btnDisabled]}
            onPress={() => { void handleSignIn(); }}
            disabled={loading}
            activeOpacity={0.8}
          >
            {loading ? <ActivityIndicator color="#0F172A" /> : <Text style={s.btnText}>Sign In</Text>}
          </TouchableOpacity>
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#0F172A' },
  container: { flex: 1, justifyContent: 'center', paddingHorizontal: 20 },
  brand: { marginBottom: 24, alignItems: 'center' },
  brandTitle: { fontSize: 32, fontWeight: '800', color: '#F8FAFC', letterSpacing: 0.4 },
  brandSub: { marginTop: 6, fontSize: 14, color: '#94A3B8', textAlign: 'center' },
  card: { backgroundColor: '#1E293B', borderRadius: 16, borderWidth: 1, borderColor: '#334155', padding: 20 },
  cardTitle: { fontSize: 20, fontWeight: '700', color: '#F8FAFC' },
  cardHint: { marginTop: 4, marginBottom: 16, fontSize: 13, lineHeight: 18, color: '#94A3B8' },
  banner: { marginBottom: 14, padding: 12, borderRadius: 10, borderWidth: 1 },
  bannerErr: { backgroundColor: 'rgba(239, 68, 68, 0.14)', borderColor: 'rgba(239, 68, 68, 0.45)' },
  bannerWarn: { backgroundColor: 'rgba(245, 158, 11, 0.15)', borderColor: 'rgba(245, 158, 11, 0.55)' },
  errText: { fontSize: 13, lineHeight: 18, color: '#FCA5A5' },
  warnTitle: { fontSize: 14, fontWeight: '700', color: '#FCD34D', marginBottom: 4 },
  warnText: { fontSize: 13, lineHeight: 18, color: '#FDE68A' },
  field: { marginBottom: 14 },
  label: { marginBottom: 6, fontSize: 13, fontWeight: '600', color: '#CBD5E1' },
  input: {
    backgroundColor: '#0F172A',
    borderWidth: 1,
    borderColor: '#334155',
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 15,
    color: '#F8FAFC',
  },
  btn: { marginTop: 6, height: 48, borderRadius: 10, backgroundColor: '#38BDF8', alignItems: 'center', justifyContent: 'center' },
  btnDisabled: { opacity: 0.65 },
  btnText: { fontSize: 16, fontWeight: '700', color: '#0F172A' },
});
