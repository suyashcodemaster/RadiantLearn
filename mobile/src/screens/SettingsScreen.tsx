import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Platform,
  ScrollView,
  Share,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import type { QualityOption } from '../../../shared/contracts';
import { DEFAULT_DAILY_CAP_MB } from '../config';
import {
  clearDebugLogs,
  formatDebugLogs,
  getDebugLogs,
  subscribeDebugLogs,
  type DebugEntry,
} from '../lib/debugLog';
import {
  getCachedLectures,
  getDataUsage,
  getSettings,
  saveSettings,
  type DataUsageState,
  type UserSettings,
} from '../lib/storage';
import { formatBytes, subscribeDataUsage } from '../services/dataUsage';
import { secureLogout } from '../services/protection';

export interface SettingsScreenProps {
  onLoggedOut: () => void;
  onBack: () => void;
}

const MIN_CAP_MB = 50;
const MAX_CAP_MB = 50_000;
const MB = 1024 * 1024;
const MONO = Platform.select({ ios: 'Menlo', android: 'monospace' });
const QUALITY_OPTIONS: readonly QualityOption[] = ['audio', '360p', '480p', '720p', '1080p'];
const QUALITY_LABELS: Record<QualityOption, string> = {
  audio: 'Audio-Only',
  '360p': '360p',
  '480p': '480p',
  '720p': '720p',
  '1080p': '1080p',
};

export function SettingsScreen({ onLoggedOut, onBack }: SettingsScreenProps): React.JSX.Element {
  const [settings, setSettings] = useState<UserSettings>({
    wifiOnlyDownloads: true,
    dailyCellularCapMb: DEFAULT_DAILY_CAP_MB,
    defaultWifiQuality: '720p',
    defaultCellularQuality: '480p',
    showDailyDataBar: true,
    demoUrlTtlSeconds: null,
    demoLeaseMinutes: null,
    demoSubscriptionExpired: false,
  });
  const [budgetInput, setBudgetInput] = useState(String(DEFAULT_DAILY_CAP_MB));
  const [budgetFeedback, setBudgetFeedback] = useState<string | null>(null);
  const [dataUsage, setDataUsage] = useState<DataUsageState>({ dateKey: '', dailyCellularBytes: 0, byLectureBytes: {} });
  const [lectureTitles, setLectureTitles] = useState<Record<string, string>>({});
  const [demoExpanded, setDemoExpanded] = useState(false);
  const [logsExpanded, setLogsExpanded] = useState(false);
  const [logFilter, setLogFilter] = useState<'all' | 'error'>('all');
  const [logs, setLogs] = useState<DebugEntry[]>(() => getDebugLogs());
  const [loggingOut, setLoggingOut] = useState(false);
  const logoutRef = useRef(false);

  useEffect(() => {
    const unsubLogs = subscribeDebugLogs(setLogs);
    const unsubUsage = subscribeDataUsage(setDataUsage);
    void (async () => {
      const [loaded, usage, cached] = await Promise.all([getSettings(), getDataUsage(), getCachedLectures()]);
      setSettings(loaded);
      setBudgetInput(String(loaded.dailyCellularCapMb));
      setDataUsage(usage);
      setLectureTitles(Object.fromEntries(cached.map((l) => [l.id, l.title])));
    })();
    return () => {
      unsubLogs();
      unsubUsage();
    };
  }, []);

  const updateSetting = async (partial: Partial<UserSettings>): Promise<void> => {
    try {
      setSettings(await saveSettings(partial));
    } catch (err) {
      Alert.alert('Save Failed', err instanceof Error ? err.message : 'Unable to save setting.');
    }
  };

  const handleSaveBudget = async (): Promise<void> => {
    const parsed = Number.parseInt(budgetInput.trim(), 10);
    if (!Number.isFinite(parsed) || parsed < MIN_CAP_MB || parsed > MAX_CAP_MB) {
      setBudgetFeedback(`Enter a whole number between ${MIN_CAP_MB} MB and ${MAX_CAP_MB} MB.`);
      return;
    }
    await updateSetting({ dailyCellularCapMb: parsed });
    setBudgetInput(String(parsed));
    setBudgetFeedback(`Saved daily cellular budget: ${formatBytes(parsed * MB)}`);
  };

  const handleLogoutPress = (): void => {
    if (logoutRef.current) return;
    Alert.alert(
      'Log Out?',
      'Logging out cancels active downloads, deletes all offline lecture files, and clears local session data.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Log Out',
          style: 'destructive',
          onPress: () => {
            if (logoutRef.current) return;
            logoutRef.current = true;
            setLoggingOut(true);
            void (async () => {
              try {
                await secureLogout();
                onLoggedOut();
              } catch (err) {
                Alert.alert('Logout Error', err instanceof Error ? err.message : 'Unable to complete logout cleanly.');
              } finally {
                logoutRef.current = false;
                setLoggingOut(false);
              }
            })();
          },
        },
      ],
    );
  };

  const renderToggle = (
    label: string,
    hint: string,
    value: boolean,
    onChange: (next: boolean) => void,
    warnTint = false,
  ): React.JSX.Element => (
    <View style={s.toggleRow}>
      <View style={s.flex1}>
        <Text style={s.rowLabel}>{label}</Text>
        <Text style={s.hint}>{hint}</Text>
      </View>
      <Switch
        value={value}
        onValueChange={onChange}
        trackColor={{ false: '#334155', true: warnTint ? '#B45309' : '#0284C7' }}
        thumbColor={value ? (warnTint ? '#FBBF24' : '#38BDF8') : '#94A3B8'}
      />
    </View>
  );

  const usageEntries = Object.entries(dataUsage.byLectureBytes)
    .filter(([, bytes]) => Number.isFinite(bytes) && bytes > 0)
    .sort(([, a], [, b]) => b - a);
  const visibleLogs = logFilter === 'error' ? logs.filter((e) => e.level === 'error') : logs;

  return (
    <SafeAreaView style={s.safe} edges={['top', 'bottom']}>
      <View style={s.topBar}>
        <TouchableOpacity style={s.backBtn} onPress={onBack}>
          <Text style={s.backText}>Back</Text>
        </TouchableOpacity>
        <Text style={s.headerTitle}>Settings</Text>
        <View style={s.spacer} />
      </View>

      <ScrollView contentContainerStyle={s.content}>
        <View style={s.card}>
          <Text style={s.sectionTitle}>Playback &amp; Data Preferences</Text>

          <Text style={s.rowLabel}>Default Wi-Fi Quality</Text>
          <View style={s.qualityChips}>
            {QUALITY_OPTIONS.map((q) => (
              <TouchableOpacity
                key={`wifi-${q}`}
                style={[s.chip, settings.defaultWifiQuality === q && s.chipActive]}
                onPress={() => { void updateSetting({ defaultWifiQuality: q }); }}
              >
                <Text style={[s.chipText, settings.defaultWifiQuality === q && s.chipTextActive]}>
                  {QUALITY_LABELS[q]}
                </Text>
              </TouchableOpacity>
            ))}
          </View>

          <View style={s.divider} />

          <Text style={s.rowLabel}>Default Cellular Quality</Text>
          <View style={s.qualityChips}>
            {QUALITY_OPTIONS.map((q) => (
              <TouchableOpacity
                key={`cell-${q}`}
                style={[s.chip, settings.defaultCellularQuality === q && s.chipActive]}
                onPress={() => { void updateSetting({ defaultCellularQuality: q }); }}
              >
                <Text style={[s.chipText, settings.defaultCellularQuality === q && s.chipTextActive]}>
                  {QUALITY_LABELS[q]}
                </Text>
              </TouchableOpacity>
            ))}
          </View>

          <View style={s.divider} />

          {renderToggle(
            'Show Daily Data Bar',
            'Show today’s data usage bar at the top of the course list and player.',
            settings.showDailyDataBar,
            (v) => { void updateSetting({ showDailyDataBar: v }); },
          )}
          <View style={s.divider} />
          {renderToggle(
            'Wi-Fi-only downloads',
            'Pause downloads automatically if Wi-Fi disconnects.',
            settings.wifiOnlyDownloads,
            (v) => { void updateSetting({ wifiOnlyDownloads: v }); },
          )}
          <View style={s.divider} />
          <Text style={s.rowLabel}>Daily cellular budget (MB)</Text>
          <Text style={s.hint}>
            Used today on cellular: {formatBytes(dataUsage.dailyCellularBytes)} of {formatBytes(settings.dailyCellularCapMb * MB)}
          </Text>
          <View style={s.budgetRow}>
            <TextInput
              style={s.input}
              value={budgetInput}
              onChangeText={(t) => {
                setBudgetInput(t);
                if (budgetFeedback) setBudgetFeedback(null);
              }}
              keyboardType="number-pad"
              placeholder={String(DEFAULT_DAILY_CAP_MB)}
              placeholderTextColor="#64748B"
            />
            <TouchableOpacity style={s.saveBtn} onPress={() => { void handleSaveBudget(); }}>
              <Text style={s.saveText}>Save</Text>
            </TouchableOpacity>
          </View>
          {budgetFeedback ? <Text style={s.feedback}>{budgetFeedback}</Text> : null}
        </View>

        <View style={s.card}>
          <Text style={s.sectionTitle}>Data Usage by Lecture</Text>
          {usageEntries.length === 0 ? (
            <Text style={s.hint}>No data usage recorded yet.</Text>
          ) : (
            usageEntries.map(([id, bytes]) => (
              <View key={id} style={s.usageRow}>
                <Text style={s.usageTitle} numberOfLines={1}>{lectureTitles[id] ?? id}</Text>
                <Text style={s.usageBytes}>{formatBytes(bytes)}</Text>
              </View>
            ))
          )}
        </View>

        <View style={s.card}>
          <TouchableOpacity style={s.accordionHeader} onPress={() => setDemoExpanded((v) => !v)} activeOpacity={0.75}>
            <Text style={s.sectionTitleInline}>Demo / Dev Controls</Text>
            <Text style={s.accordionToggle}>{demoExpanded ? 'Hide' : 'Show'}</Text>
          </TouchableOpacity>
          {demoExpanded ? (
            <View style={s.accordionBody}>
              {renderToggle(
                '30s signed URL TTL',
                'Test mid-stream and mid-download URL refresh cleanly.',
                settings.demoUrlTtlSeconds === 30,
                (v) => { void updateSetting({ demoUrlTtlSeconds: v ? 30 : null }); },
              )}
              <View style={s.divider} />
              {renderToggle(
                '1-min offline lease',
                'Applies on next license refresh to test expiry quickly.',
                settings.demoLeaseMinutes === 1,
                (v) => { void updateSetting({ demoLeaseMinutes: v ? 1 : null }); },
              )}
              <View style={s.divider} />
              {renderToggle(
                'Simulate Expired Subscription',
                'Client-side demo toggle only; locks playback locally until turned off.',
                settings.demoSubscriptionExpired,
                (v) => { void updateSetting({ demoSubscriptionExpired: v }); },
                true,
              )}
            </View>
          ) : null}
        </View>

        <View style={s.card}>
          <TouchableOpacity style={s.accordionHeader} onPress={() => setLogsExpanded((v) => !v)} activeOpacity={0.75}>
            <Text style={s.sectionTitleInline}>Live Debug Log (Temporary)</Text>
            <Text style={s.accordionToggle}>{logsExpanded ? 'Hide' : 'Show'}</Text>
          </TouchableOpacity>
          {logsExpanded ? (
            <View style={s.accordionBody}>
              <View style={s.logToolbar}>
                <View style={s.chipRow}>
                  {(['all', 'error'] as const).map((mode) => (
                    <TouchableOpacity
                      key={mode}
                      style={[s.chip, logFilter === mode && s.chipActive]}
                      onPress={() => setLogFilter(mode)}
                    >
                      <Text style={[s.chipText, logFilter === mode && s.chipTextActive]}>
                        {mode === 'all' ? `All (${logs.length})` : `Errors (${logs.filter((e) => e.level === 'error').length})`}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>
                <View style={s.chipRow}>
                  <TouchableOpacity
                    style={s.logActionBtn}
                    onPress={() => {
                      void Share.share({ message: formatDebugLogs(visibleLogs) }).catch((err) => {
                        Alert.alert('Share Failed', err instanceof Error ? err.message : 'Unable to share logs.');
                      });
                    }}
                  >
                    <Text style={s.logActionText}>Share</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={s.logActionBtn} onPress={clearDebugLogs}>
                    <Text style={s.logActionText}>Clear</Text>
                  </TouchableOpacity>
                </View>
              </View>
              <ScrollView style={s.logBox} nestedScrollEnabled>
                {visibleLogs.length === 0 ? (
                  <Text style={s.logEmpty}>No matching log entries.</Text>
                ) : (
                  visibleLogs.map((entry) => (
                    <Text
                      key={entry.id}
                      style={[
                        s.logLine,
                        entry.level === 'error' ? s.logErr : entry.level === 'warn' ? s.logWarn : s.logInfo,
                      ]}
                    >
                      {`[${entry.ts}] [${entry.tag}] ${entry.message}`}
                    </Text>
                  ))
                )}
              </ScrollView>
            </View>
          ) : null}
        </View>

        <View style={s.card}>
          <Text style={s.sectionTitle}>Account</Text>
          <Text style={s.hint}>Logging out securely wipes offline lecture files and keys from this device.</Text>
          <TouchableOpacity style={[s.logoutBtn, loggingOut && s.dim]} disabled={loggingOut} onPress={handleLogoutPress}>
            {loggingOut ? <ActivityIndicator color="#FEE2E2" /> : <Text style={s.logoutText}>Log Out</Text>}
          </TouchableOpacity>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  flex1: { flex: 1 },
  safe: { flex: 1, backgroundColor: '#0F172A' },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#1E293B',
  },
  backBtn: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 9, backgroundColor: '#1E293B', borderWidth: 1, borderColor: '#334155', minWidth: 64, alignItems: 'center' },
  backText: { fontSize: 13, fontWeight: '600', color: '#E2E8F0' },
  headerTitle: { fontSize: 18, fontWeight: '700', color: '#F8FAFC' },
  spacer: { width: 64 },
  content: { padding: 16, gap: 14, paddingBottom: 32 },
  card: { backgroundColor: '#1E293B', borderRadius: 14, borderWidth: 1, borderColor: '#334155', padding: 16 },
  sectionTitle: { fontSize: 15, fontWeight: '700', color: '#F8FAFC', marginBottom: 12 },
  sectionTitleInline: { fontSize: 15, fontWeight: '700', color: '#F8FAFC' },
  toggleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  rowLabel: { fontSize: 14, fontWeight: '600', color: '#E2E8F0' },
  hint: { marginTop: 2, fontSize: 12, lineHeight: 17, color: '#94A3B8' },
  divider: { height: 1, backgroundColor: '#334155', marginVertical: 14 },
  budgetRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 10 },
  input: {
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
  saveBtn: { paddingHorizontal: 18, paddingVertical: 11, borderRadius: 10, backgroundColor: '#38BDF8' },
  saveText: { fontSize: 14, fontWeight: '700', color: '#0F172A' },
  feedback: { marginTop: 8, fontSize: 12, color: '#7DD3FC' },
  usageRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: '#334155', gap: 12 },
  usageTitle: { flex: 1, fontSize: 13, color: '#E2E8F0' },
  usageBytes: { fontSize: 13, fontWeight: '700', color: '#F8FAFC' },
  accordionHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  accordionToggle: { fontSize: 13, fontWeight: '600', color: '#38BDF8' },
  accordionBody: { marginTop: 14 },
  logToolbar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginBottom: 10 },
  chipRow: { flexDirection: 'row', gap: 6 },
  qualityChips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8 },
  chip: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999, backgroundColor: '#0F172A', borderWidth: 1, borderColor: '#334155' },
  chipActive: { borderColor: '#38BDF8', backgroundColor: 'rgba(56, 189, 248, 0.16)' },
  chipText: { fontSize: 11, fontWeight: '600', color: '#94A3B8' },
  chipTextActive: { color: '#7DD3FC' },
  logActionBtn: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8, backgroundColor: '#0F172A', borderWidth: 1, borderColor: '#475569' },
  logActionText: { fontSize: 11, fontWeight: '600', color: '#E2E8F0' },
  logBox: { maxHeight: 220, backgroundColor: '#020617', borderRadius: 10, borderWidth: 1, borderColor: '#334155', padding: 10 },
  logEmpty: { fontFamily: MONO, fontSize: 11, color: '#64748B' },
  logLine: { fontFamily: MONO, fontSize: 10, lineHeight: 15, marginBottom: 3 },
  logInfo: { color: '#CBD5E1' },
  logWarn: { color: '#FCD34D' },
  logErr: { color: '#FCA5A5' },
  logoutBtn: { marginTop: 12, height: 46, borderRadius: 10, backgroundColor: '#B91C1C', alignItems: 'center', justifyContent: 'center' },
  logoutText: { fontSize: 15, fontWeight: '700', color: '#FEF2F2' },
  dim: { opacity: 0.6 },
});
