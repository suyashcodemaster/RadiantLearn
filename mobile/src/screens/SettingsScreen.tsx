import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { DEFAULT_DAILY_CAP_MB } from '../config';
import {
  getCachedLectures,
  getDataUsage,
  getSettings,
  saveSettings,
  type DataUsageState,
  type UserSettings,
} from '../lib/storage';
import { formatBytes } from '../services/dataUsage';
import { secureLogout } from '../services/protection';

export interface SettingsScreenProps {
  onLoggedOut: () => void;
  onBack: () => void;
}

const MIN_DAILY_CAP_MB = 50;
const MAX_DAILY_CAP_MB = 50_000;
const MB = 1024 * 1024;

export function SettingsScreen({
  onLoggedOut,
  onBack,
}: SettingsScreenProps): React.JSX.Element {
  const [settings, setSettings] = useState<UserSettings>({
    wifiOnlyDownloads: true,
    dailyCellularCapMb: DEFAULT_DAILY_CAP_MB,
    demoUrlTtlSeconds: null,
    demoLeaseMinutes: null,
    demoSubscriptionExpired: false,
  });
  const [budgetInput, setBudgetInput] = useState(String(DEFAULT_DAILY_CAP_MB));
  const [budgetFeedback, setBudgetFeedback] = useState<string | null>(null);

  const [dataUsage, setDataUsage] = useState<DataUsageState>({
    dateKey: '',
    dailyCellularBytes: 0,
    byLectureBytes: {},
  });
  const [lectureTitles, setLectureTitles] = useState<Record<string, string>>({});

  const [demoExpanded, setDemoExpanded] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const logoutInFlightRef = useRef(false);

  useEffect(() => {
    void (async () => {
      const [loadedSettings, loadedUsage, cachedLectures] = await Promise.all([
        getSettings(),
        getDataUsage(),
        getCachedLectures(),
      ]);
      setSettings(loadedSettings);
      setBudgetInput(String(loadedSettings.dailyCellularCapMb));
      setDataUsage(loadedUsage);

      const titles: Record<string, string> = {};
      for (const lecture of cachedLectures) {
        titles[lecture.id] = lecture.title;
      }
      setLectureTitles(titles);
    })();
  }, []);

  const updateSetting = async (partial: Partial<UserSettings>): Promise<void> => {
    try {
      const updated = await saveSettings(partial);
      setSettings(updated);
    } catch (err) {
      Alert.alert(
        'Save Failed',
        err instanceof Error ? err.message : 'Unable to save setting.',
      );
    }
  };

  const handleSaveBudget = async (): Promise<void> => {
    const parsed = Number.parseInt(budgetInput.trim(), 10);
    if (!Number.isFinite(parsed) || parsed < MIN_DAILY_CAP_MB || parsed > MAX_DAILY_CAP_MB) {
      setBudgetFeedback(
        `Enter a whole number between ${MIN_DAILY_CAP_MB} MB and ${MAX_DAILY_CAP_MB} MB.`,
      );
      return;
    }

    await updateSetting({ dailyCellularCapMb: parsed });
    setBudgetInput(String(parsed));
    setBudgetFeedback(`Saved daily cellular budget: ${formatBytes(parsed * MB)}`);
  };

  const performLogout = async (): Promise<void> => {
    if (logoutInFlightRef.current) return;
    logoutInFlightRef.current = true;
    setLoggingOut(true);

    try {
      await secureLogout();
      onLoggedOut();
    } catch (err) {
      Alert.alert(
        'Logout Error',
        err instanceof Error ? err.message : 'Unable to complete logout cleanly.',
      );
    } finally {
      logoutInFlightRef.current = false;
      setLoggingOut(false);
    }
  };

  const handleLogoutPress = (): void => {
    if (logoutInFlightRef.current) return;
    Alert.alert(
      'Log Out?',
      'Logging out will cancel active downloads, delete all offline lecture files, and clear local session data on this device.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Log Out',
          style: 'destructive',
          onPress: () => {
            void performLogout();
          },
        },
      ],
    );
  };

  const usageEntries = Object.entries(dataUsage.byLectureBytes)
    .filter(([, bytes]) => Number.isFinite(bytes) && bytes > 0)
    .sort(([, a], [, b]) => b - a);

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'bottom']}>
      <View style={styles.topBar}>
        <TouchableOpacity style={styles.backButton} onPress={onBack}>
          <Text style={styles.backButtonText}>Back</Text>
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Settings</Text>
        <View style={styles.headerSpacer} />
      </View>

      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Downloads &amp; Data</Text>

          <View style={styles.toggleRow}>
            <View style={styles.toggleCopy}>
              <Text style={styles.rowLabel}>Wi-Fi-only downloads</Text>
              <Text style={styles.rowHint}>
                Pause downloads automatically if Wi-Fi disconnects.
              </Text>
            </View>
            <Switch
              value={settings.wifiOnlyDownloads}
              onValueChange={(value) => {
                void updateSetting({ wifiOnlyDownloads: value });
              }}
              trackColor={{ false: '#334155', true: '#0284C7' }}
              thumbColor={settings.wifiOnlyDownloads ? '#38BDF8' : '#94A3B8'}
            />
          </View>

          <View style={styles.divider} />

          <Text style={styles.rowLabel}>Daily cellular budget (MB)</Text>
          <Text style={styles.rowHint}>
            Used today on cellular: {formatBytes(dataUsage.dailyCellularBytes)} of{' '}
            {formatBytes(settings.dailyCellularCapMb * MB)}
          </Text>

          <View style={styles.budgetRow}>
            <TextInput
              style={styles.budgetInput}
              value={budgetInput}
              onChangeText={(text) => {
                setBudgetInput(text);
                if (budgetFeedback) setBudgetFeedback(null);
              }}
              keyboardType="number-pad"
              placeholder={String(DEFAULT_DAILY_CAP_MB)}
              placeholderTextColor="#64748B"
            />
            <TouchableOpacity
              style={styles.saveBudgetButton}
              onPress={() => {
                void handleSaveBudget();
              }}
            >
              <Text style={styles.saveBudgetButtonText}>Save</Text>
            </TouchableOpacity>
          </View>
          {budgetFeedback ? <Text style={styles.feedbackText}>{budgetFeedback}</Text> : null}
        </View>

        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Data Usage by Lecture</Text>
          {usageEntries.length === 0 ? (
            <Text style={styles.emptyUsageText}>No data usage recorded yet.</Text>
          ) : (
            usageEntries.map(([lectureId, bytes]) => (
              <View key={lectureId} style={styles.usageRow}>
                <Text style={styles.usageLectureTitle} numberOfLines={1}>
                  {lectureTitles[lectureId] ?? lectureId}
                </Text>
                <Text style={styles.usageBytes}>{formatBytes(bytes)}</Text>
              </View>
            ))
          )}
        </View>

        <View style={styles.card}>
          <TouchableOpacity
            style={styles.accordionHeader}
            onPress={() => setDemoExpanded((prev) => !prev)}
            activeOpacity={0.75}
          >
            <Text style={styles.sectionTitleNoMargin}>Demo / Dev Controls</Text>
            <Text style={styles.accordionToggle}>{demoExpanded ? 'Hide' : 'Show'}</Text>
          </TouchableOpacity>

          {demoExpanded ? (
            <View style={styles.demoBody}>
              <View style={styles.toggleRow}>
                <View style={styles.toggleCopy}>
                  <Text style={styles.rowLabel}>30s signed URL TTL</Text>
                  <Text style={styles.rowHint}>
                    Test mid-stream and mid-download URL refresh cleanly.
                  </Text>
                </View>
                <Switch
                  value={settings.demoUrlTtlSeconds === 30}
                  onValueChange={(value) => {
                    void updateSetting({ demoUrlTtlSeconds: value ? 30 : null });
                  }}
                  trackColor={{ false: '#334155', true: '#0284C7' }}
                  thumbColor={settings.demoUrlTtlSeconds === 30 ? '#38BDF8' : '#94A3B8'}
                />
              </View>

              <View style={styles.divider} />

              <View style={styles.toggleRow}>
                <View style={styles.toggleCopy}>
                  <Text style={styles.rowLabel}>1-min offline lease</Text>
                  <Text style={styles.rowHint}>
                    Applies on next license refresh to test expiry quickly.
                  </Text>
                </View>
                <Switch
                  value={settings.demoLeaseMinutes === 1}
                  onValueChange={(value) => {
                    void updateSetting({ demoLeaseMinutes: value ? 1 : null });
                  }}
                  trackColor={{ false: '#334155', true: '#0284C7' }}
                  thumbColor={settings.demoLeaseMinutes === 1 ? '#38BDF8' : '#94A3B8'}
                />
              </View>

              <View style={styles.divider} />

              <View style={styles.toggleRow}>
                <View style={styles.toggleCopy}>
                  <Text style={styles.rowLabel}>Simulate Expired Subscription</Text>
                  <Text style={styles.rowHint}>
                    Client-side demo toggle only; locks playback locally until turned off.
                  </Text>
                </View>
                <Switch
                  value={settings.demoSubscriptionExpired}
                  onValueChange={(value) => {
                    void updateSetting({ demoSubscriptionExpired: value });
                  }}
                  trackColor={{ false: '#334155', true: '#B45309' }}
                  thumbColor={settings.demoSubscriptionExpired ? '#FBBF24' : '#94A3B8'}
                />
              </View>
            </View>
          ) : null}
        </View>

        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Account</Text>
          <Text style={styles.rowHint}>
            Logging out securely wipes offline lecture files and keys from this device.
          </Text>
          <TouchableOpacity
            style={[styles.logoutButton, loggingOut && styles.buttonDisabled]}
            disabled={loggingOut}
            onPress={handleLogoutPress}
          >
            {loggingOut ? (
              <ActivityIndicator color="#FEE2E2" />
            ) : (
              <Text style={styles.logoutButtonText}>Log Out</Text>
            )}
          </TouchableOpacity>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#0F172A',
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#1E293B',
  },
  backButton: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 9,
    backgroundColor: '#1E293B',
    borderWidth: 1,
    borderColor: '#334155',
    minWidth: 64,
    alignItems: 'center',
  },
  backButtonText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#E2E8F0',
  },
  headerTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: '#F8FAFC',
  },
  headerSpacer: {
    width: 64,
  },
  content: {
    padding: 16,
    gap: 14,
    paddingBottom: 32,
  },
  card: {
    backgroundColor: '#1E293B',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#334155',
    padding: 16,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: '#F8FAFC',
    marginBottom: 12,
  },
  sectionTitleNoMargin: {
    fontSize: 15,
    fontWeight: '700',
    color: '#F8FAFC',
  },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  toggleCopy: {
    flex: 1,
  },
  rowLabel: {
    fontSize: 14,
    fontWeight: '600',
    color: '#E2E8F0',
  },
  rowHint: {
    marginTop: 2,
    fontSize: 12,
    lineHeight: 17,
    color: '#94A3B8',
  },
  divider: {
    height: 1,
    backgroundColor: '#334155',
    marginVertical: 14,
  },
  budgetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 10,
  },
  budgetInput: {
    flex: 1,
    backgroundColor: '#0F172A',
    borderWidth: 1,
    borderColor: '#334155',
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: 15,
    color: '#F8FAFC',
  },
  saveBudgetButton: {
    paddingHorizontal: 18,
    paddingVertical: 11,
    borderRadius: 10,
    backgroundColor: '#38BDF8',
  },
  saveBudgetButtonText: {
    fontSize: 14,
    fontWeight: '700',
    color: '#0F172A',
  },
  feedbackText: {
    marginTop: 8,
    fontSize: 12,
    color: '#7DD3FC',
  },
  emptyUsageText: {
    fontSize: 13,
    color: '#94A3B8',
  },
  usageRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: '#334155',
    gap: 12,
  },
  usageLectureTitle: {
    flex: 1,
    fontSize: 13,
    color: '#E2E8F0',
  },
  usageBytes: {
    fontSize: 13,
    fontWeight: '700',
    color: '#F8FAFC',
  },
  accordionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  accordionToggle: {
    fontSize: 13,
    fontWeight: '600',
    color: '#38BDF8',
  },
  demoBody: {
    marginTop: 14,
  },
  logoutButton: {
    marginTop: 12,
    height: 46,
    borderRadius: 10,
    backgroundColor: '#B91C1C',
    alignItems: 'center',
    justifyContent: 'center',
  },
  logoutButtonText: {
    fontSize: 15,
    fontWeight: '700',
    color: '#FEF2F2',
  },
  buttonDisabled: {
    opacity: 0.6,
  },
});

export default SettingsScreen;
