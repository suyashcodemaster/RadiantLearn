import { useCallback, useEffect, useState } from 'react';
import { StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';

const REPOSITION_INTERVAL_MS = 15_000;
const EDGE_PADDING = 14;
const ESTIMATED_LABEL_WIDTH = 220;
const ESTIMATED_LABEL_HEIGHT = 24;

export interface WatermarkProps {
  email: string;
}

type Position = {
  top: number;
  left: number;
};

function formatClockTime(date: Date): string {
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

function pickRandomPosition(width: number, height: number): Position {
  const maxLeft = Math.max(EDGE_PADDING, width - ESTIMATED_LABEL_WIDTH - EDGE_PADDING);
  const maxTop = Math.max(EDGE_PADDING, height - ESTIMATED_LABEL_HEIGHT - EDGE_PADDING);
  const leftRange = Math.max(0, maxLeft - EDGE_PADDING);
  const topRange = Math.max(0, maxTop - EDGE_PADDING);

  return {
    left: Math.round(EDGE_PADDING + Math.random() * leftRange),
    top: Math.round(EDGE_PADDING + Math.random() * topRange),
  };
}

export function Watermark({ email }: WatermarkProps) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [position, setPosition] = useState<Position>({ top: 20, left: 16 });
  const [clockText, setClockText] = useState(() => formatClockTime(new Date()));

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    setSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
  }, []);

  useEffect(() => {
    if (size.width <= 0 || size.height <= 0) {
      return;
    }

    const update = () => {
      setPosition(pickRandomPosition(size.width, size.height));
      setClockText(formatClockTime(new Date()));
    };

    update();
    const timer = setInterval(update, REPOSITION_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [size.height, size.width]);

  return (
    <View style={styles.overlay} pointerEvents="none" onLayout={handleLayout}>
      <Text
        numberOfLines={1}
        ellipsizeMode="middle"
        style={[styles.label, { top: position.top, left: position.left }]}
      >
        {email} • {clockText}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    overflow: 'hidden',
    zIndex: 20,
  },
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
