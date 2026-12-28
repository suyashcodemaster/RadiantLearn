import { Modal, Pressable, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import type { Lecture, LectureVariant, QualityOption } from '../../../shared/contracts';
import { exceedsDailyBudget, formatBytes, pickDefaultQuality } from '../services/dataUsage';

export interface QualitySheetProps {
  visible: boolean;
  lecture: Lecture | null;
  mode: 'stream' | 'download';
  isCellular: boolean;
  dailyCapMb: number;
  usedTodayBytes: number;
  onSelect: (quality: QualityOption) => void;
  onClose: () => void;
}

const QUALITY_ORDER: readonly QualityOption[] = ['audio', '360p', '480p', '720p', '1080p'];
const LABELS: Record<QualityOption, string> = {
  audio: 'Audio-Only',
  '360p': '360p',
  '480p': '480p',
  '720p': '720p',
  '1080p': '1080p',
};
const HINTS: Record<QualityOption, string> = {
  audio: 'Lowest data usage, ideal for listening',
  '360p': 'Compact video for slower networks',
  '480p': 'Balanced standard definition',
  '720p': 'Crisp HD for slides and formulas',
  '1080p': 'Full HD, highest data usage',
};
const MB = 1024 * 1024;

function sortVariants(variants: LectureVariant[]): LectureVariant[] {
  const map = new Map(variants.map((v) => [v.quality, v]));
  return QUALITY_ORDER.flatMap((q) => (map.has(q) ? [map.get(q)!] : []));
}

export function QualitySheet({
  visible,
  lecture,
  mode,
  isCellular,
  dailyCapMb,
  usedTodayBytes,
  onSelect,
  onClose,
}: QualitySheetProps): React.JSX.Element {
  const variants = lecture ? sortVariants(lecture.variants) : [];
  const recommended = lecture ? pickDefaultQuality(variants, isCellular) : null;
  const capBytes = dailyCapMb > 0 ? dailyCapMb * MB : 0;
  const anyOverBudget =
    isCellular && capBytes > 0 && variants.some((v) => exceedsDailyBudget(v.sizeBytes, dailyCapMb, usedTodayBytes));

  return (
    <Modal visible={visible && lecture !== null} transparent animationType="slide" onRequestClose={onClose}>
      <View style={s.backdrop}>
        <Pressable style={s.flex1} onPress={onClose} />
        <View style={s.sheet}>
          <View style={s.handle} />
          <View style={s.rowBetween}>
            <View style={s.flex1}>
              <Text style={s.title}>{mode === 'download' ? 'Choose Download Quality' : 'Choose Stream Quality'}</Text>
              {lecture ? <Text style={s.subtitle} numberOfLines={2}>{lecture.title}</Text> : null}
            </View>
            <TouchableOpacity onPress={onClose} hitSlop={10} style={s.closeBtn} accessibilityRole="button" accessibilityLabel="Close quality selector">
              <Text style={s.closeText}>Close</Text>
            </TouchableOpacity>
          </View>

          <View style={s.contextRow}>
            <Text style={s.contextText}>Network: {isCellular ? 'Cellular' : 'Wi-Fi'}</Text>
            {isCellular && capBytes > 0 ? (
              <Text style={s.contextText}>Today: {formatBytes(usedTodayBytes)} / {formatBytes(capBytes)}</Text>
            ) : null}
          </View>

          {anyOverBudget ? (
            <View style={s.warningBanner}>
              <Text style={s.warningTitle}>Daily Cellular Budget Notice</Text>
              <Text style={s.warningBody}>
                Marked options exceed your daily cellular budget of {formatBytes(capBytes)}. You can still continue.
              </Text>
            </View>
          ) : null}

          <ScrollView style={s.list} contentContainerStyle={s.listContent}>
            {variants.map((v) => {
              const isRec = v.quality === recommended;
              const over = isCellular && exceedsDailyBudget(v.sizeBytes, dailyCapMb, usedTodayBytes);
              const overBytes = over ? usedTodayBytes + v.sizeBytes - capBytes : 0;
              return (
                <TouchableOpacity
                  key={v.quality}
                  style={[s.option, isRec && s.optionRec, over && s.optionWarn]}
                  onPress={() => onSelect(v.quality)}
                  activeOpacity={0.75}
                >
                  <View style={s.flex1}>
                    <View style={s.titleRow}>
                      <Text style={s.optionLabel}>{LABELS[v.quality]}</Text>
                      {isRec ? (
                        <View style={s.pill}>
                          <Text style={s.pillText}>{isCellular ? 'Cellular default' : 'Wi-Fi default'}</Text>
                        </View>
                      ) : null}
                    </View>
                    <Text style={s.hint}>{HINTS[v.quality]}</Text>
                    {over ? <Text style={s.overText}>Exceeds daily cellular budget by {formatBytes(overBytes)}</Text> : null}
                  </View>
                  <View style={s.right}>
                    <Text style={s.size}>{formatBytes(v.sizeBytes)}</Text>
                    <Text style={s.action}>{mode === 'download' ? 'Download' : 'Play'}</Text>
                  </View>
                </TouchableOpacity>
              );
            })}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const s = StyleSheet.create({
  flex1: { flex: 1 },
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(2, 6, 23, 0.72)' },
  sheet: {
    backgroundColor: '#1E293B',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderTopWidth: 1,
    borderColor: '#334155',
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 24,
    maxHeight: 540,
  },
  handle: { width: 40, height: 4, borderRadius: 2, backgroundColor: '#475569', alignSelf: 'center', marginBottom: 12 },
  rowBetween: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 },
  title: { fontSize: 18, fontWeight: '700', color: '#F8FAFC' },
  subtitle: { marginTop: 4, fontSize: 13, color: '#94A3B8' },
  closeBtn: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: '#0F172A', borderWidth: 1, borderColor: '#334155' },
  closeText: { fontSize: 13, fontWeight: '600', color: '#CBD5E1' },
  contextRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 12,
    paddingVertical: 8,
    paddingHorizontal: 10,
    backgroundColor: '#0F172A',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#334155',
  },
  contextText: { fontSize: 12, color: '#CBD5E1', fontWeight: '500' },
  warningBanner: {
    marginTop: 10,
    padding: 10,
    borderRadius: 10,
    backgroundColor: 'rgba(245, 158, 11, 0.14)',
    borderWidth: 1,
    borderColor: 'rgba(245, 158, 11, 0.5)',
  },
  warningTitle: { fontSize: 13, fontWeight: '700', color: '#FCD34D' },
  warningBody: { marginTop: 2, fontSize: 12, lineHeight: 17, color: '#FDE68A' },
  list: { marginTop: 12 },
  listContent: { gap: 8, paddingBottom: 8 },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 14,
    borderRadius: 12,
    backgroundColor: '#0F172A',
    borderWidth: 1,
    borderColor: '#334155',
    gap: 12,
  },
  optionRec: { borderColor: '#38BDF8' },
  optionWarn: { borderColor: 'rgba(245, 158, 11, 0.65)' },
  titleRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  optionLabel: { fontSize: 15, fontWeight: '700', color: '#F8FAFC' },
  pill: {
    backgroundColor: 'rgba(56, 189, 248, 0.16)',
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderWidth: 1,
    borderColor: 'rgba(56, 189, 248, 0.45)',
  },
  pillText: { fontSize: 11, fontWeight: '600', color: '#7DD3FC' },
  hint: { marginTop: 3, fontSize: 12, color: '#94A3B8' },
  overText: { marginTop: 4, fontSize: 12, fontWeight: '600', color: '#FCD34D' },
  right: { alignItems: 'flex-end' },
  size: { fontSize: 14, fontWeight: '700', color: '#F8FAFC' },
  action: { marginTop: 2, fontSize: 11, fontWeight: '600', color: '#38BDF8' },
});
