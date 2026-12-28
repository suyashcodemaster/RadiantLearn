import React from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import type { Lecture, LectureVariant, QualityOption } from '../../../shared/contracts';
import {
  exceedsDailyBudget,
  formatBytes,
  pickDefaultQuality,
} from '../services/dataUsage';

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

const QUALITY_LABELS: Record<QualityOption, string> = {
  audio: 'Audio-Only',
  '360p': '360p',
  '480p': '480p',
  '720p': '720p',
  '1080p': '1080p',
};

const QUALITY_HINTS: Record<QualityOption, string> = {
  audio: 'Lowest data usage, ideal for listening',
  '360p': 'Compact video for slower networks',
  '480p': 'Balanced standard definition',
  '720p': 'Crisp HD for slides and formulas',
  '1080p': 'Full HD, highest data usage',
};

const MB = 1024 * 1024;

function sortVariants(variants: LectureVariant[]): LectureVariant[] {
  const byQuality = new Map<QualityOption, LectureVariant>();
  for (const variant of variants) {
    byQuality.set(variant.quality, variant);
  }
  const ordered: LectureVariant[] = [];
  for (const quality of QUALITY_ORDER) {
    const found = byQuality.get(quality);
    if (found) ordered.push(found);
  }
  return ordered;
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
  const anyExceedsBudget =
    isCellular &&
    capBytes > 0 &&
    variants.some((v) => exceedsDailyBudget(v.sizeBytes, dailyCapMb, usedTodayBytes));

  return (
    <Modal
      visible={visible && lecture !== null}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <View style={styles.backdrop}>
        <Pressable style={styles.dismissArea} onPress={onClose} />
        <View style={styles.sheet}>
          <View style={styles.handle} />
          <View style={styles.headerRow}>
            <View style={styles.headerText}>
              <Text style={styles.title}>
                {mode === 'download' ? 'Choose Download Quality' : 'Choose Stream Quality'}
              </Text>
              {lecture ? (
                <Text style={styles.subtitle} numberOfLines={2}>
                  {lecture.title}
                </Text>
              ) : null}
            </View>
            <TouchableOpacity
              onPress={onClose}
              hitSlop={10}
              style={styles.closeButton}
              accessibilityRole="button"
              accessibilityLabel="Close quality selector"
            >
              <Text style={styles.closeButtonText}>Close</Text>
            </TouchableOpacity>
          </View>

          <View style={styles.contextRow}>
            <Text style={styles.contextLabel}>
              Network: {isCellular ? 'Cellular' : 'Wi-Fi'}
            </Text>
            {isCellular && capBytes > 0 ? (
              <Text style={styles.contextLabel}>
                Today: {formatBytes(usedTodayBytes)} / {formatBytes(capBytes)}
              </Text>
            ) : null}
          </View>

          {anyExceedsBudget ? (
            <View style={styles.warningBanner}>
              <Text style={styles.warningTitle}>Daily Cellular Budget Notice</Text>
              <Text style={styles.warningBody}>
                Marked options would exceed your daily cellular budget of{' '}
                {formatBytes(capBytes)}. You can still continue if needed.
              </Text>
            </View>
          ) : null}

          <ScrollView style={styles.list} contentContainerStyle={styles.listContent}>
            {variants.map((variant) => {
              const isRecommended = variant.quality === recommended;
              const overBudget =
                isCellular && exceedsDailyBudget(variant.sizeBytes, dailyCapMb, usedTodayBytes);
              const overByBytes = overBudget ? usedTodayBytes + variant.sizeBytes - capBytes : 0;

              return (
                <TouchableOpacity
                  key={variant.quality}
                  style={[
                    styles.optionRow,
                    isRecommended && styles.optionRowRecommended,
                    overBudget && styles.optionRowWarning,
                  ]}
                  onPress={() => onSelect(variant.quality)}
                  activeOpacity={0.75}
                >
                  <View style={styles.optionLeft}>
                    <View style={styles.optionTitleRow}>
                      <Text style={styles.optionLabel}>{QUALITY_LABELS[variant.quality]}</Text>
                      {isRecommended ? (
                        <View style={styles.recommendedPill}>
                          <Text style={styles.recommendedPillText}>
                            {isCellular ? 'Cellular default' : 'Wi-Fi default'}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    <Text style={styles.optionHint}>{QUALITY_HINTS[variant.quality]}</Text>
                    {overBudget ? (
                      <Text style={styles.overBudgetText}>
                        Exceeds daily cellular budget by {formatBytes(overByBytes)}
                      </Text>
                    ) : null}
                  </View>
                  <View style={styles.optionRight}>
                    <Text style={styles.sizeText}>{formatBytes(variant.sizeBytes)}</Text>
                    <Text style={styles.actionHint}>
                      {mode === 'download' ? 'Download' : 'Play'}
                    </Text>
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

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: 'rgba(2, 6, 23, 0.72)',
  },
  dismissArea: {
    flex: 1,
  },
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
  handle: {
    width: 40,
    height: 4,
    borderRadius: 2,
    backgroundColor: '#475569',
    alignSelf: 'center',
    marginBottom: 12,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 12,
  },
  headerText: {
    flex: 1,
  },
  title: {
    fontSize: 18,
    fontWeight: '700',
    color: '#F8FAFC',
  },
  subtitle: {
    marginTop: 4,
    fontSize: 13,
    color: '#94A3B8',
  },
  closeButton: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: '#0F172A',
    borderWidth: 1,
    borderColor: '#334155',
  },
  closeButtonText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#CBD5E1',
  },
  contextRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 12,
    paddingVertical: 8,
    paddingHorizontal: 10,
    backgroundColor: '#0F172A',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#334155',
  },
  contextLabel: {
    fontSize: 12,
    color: '#CBD5E1',
    fontWeight: '500',
  },
  warningBanner: {
    marginTop: 10,
    padding: 10,
    borderRadius: 10,
    backgroundColor: 'rgba(245, 158, 11, 0.14)',
    borderWidth: 1,
    borderColor: 'rgba(245, 158, 11, 0.5)',
  },
  warningTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#FCD34D',
  },
  warningBody: {
    marginTop: 2,
    fontSize: 12,
    lineHeight: 17,
    color: '#FDE68A',
  },
  list: {
    marginTop: 12,
  },
  listContent: {
    gap: 8,
    paddingBottom: 8,
  },
  optionRow: {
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
  optionRowRecommended: {
    borderColor: '#38BDF8',
  },
  optionRowWarning: {
    borderColor: 'rgba(245, 158, 11, 0.65)',
  },
  optionLeft: {
    flex: 1,
  },
  optionTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
  },
  optionLabel: {
    fontSize: 15,
    fontWeight: '700',
    color: '#F8FAFC',
  },
  recommendedPill: {
    backgroundColor: 'rgba(56, 189, 248, 0.16)',
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderWidth: 1,
    borderColor: 'rgba(56, 189, 248, 0.45)',
  },
  recommendedPillText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#7DD3FC',
  },
  optionHint: {
    marginTop: 3,
    fontSize: 12,
    color: '#94A3B8',
  },
  overBudgetText: {
    marginTop: 4,
    fontSize: 12,
    fontWeight: '600',
    color: '#FCD34D',
  },
  optionRight: {
    alignItems: 'flex-end',
  },
  sizeText: {
    fontSize: 14,
    fontWeight: '700',
    color: '#F8FAFC',
  },
  actionHint: {
    marginTop: 2,
    fontSize: 11,
    fontWeight: '600',
    color: '#38BDF8',
  },
});

export default QualitySheet;
