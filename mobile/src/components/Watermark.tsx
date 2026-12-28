import { useCallback, useEffect, useState } from 'react';
import { StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';

const REPOSITION_INTERVAL_MS = 15_000;
const EDGE_PADDING = 14;

export interface WatermarkProps {
  email: string;
}

const formatClock = (d: Date) =>
  `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

const pickPosition = (w: number, h: number) => ({
  left: Math.round(EDGE_PADDING + Math.random() * Math.max(0, w - 220 - EDGE_PADDING * 2)),
  top: Math.round(EDGE_PADDING + Math.random() * Math.max(0, h - 24 - EDGE_PADDING * 2)),
});

export function Watermark({ email }: WatermarkProps) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [pos, setPos] = useState({ top: 20, left: 16 });
  const [clock, setClock] = useState(() => formatClock(new Date()));

  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    setSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
  }, []);

  useEffect(() => {
    if (size.width <= 0 || size.height <= 0) return;
    const tick = () => {
      setPos(pickPosition(size.width, size.height));
      setClock(formatClock(new Date()));
    };
    tick();
    const timer = setInterval(tick, REPOSITION_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [size.height, size.width]);

  return (
    <View style={styles.overlay} pointerEvents="none" onLayout={onLayout}>
      <Text numberOfLines={1} ellipsizeMode="middle" style={[styles.label, pos]}>
        {email} • {clock}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, overflow: 'hidden', zIndex: 20 },
  label: {
    position: 'absolute',
    color: 'rgba(255, 255, 255, 0.28)',
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.3,
    textShadowColor: 'rgba(0, 0, 0, 0.55)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 2,
    maxWidth: 260,
  },
});
