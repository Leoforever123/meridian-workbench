import React from 'react';
import { BackHandler } from 'react-native';
import { Easing, useSharedValue, withTiming } from 'react-native-reanimated';
import { router, useIsFocused } from 'expo-router';
import { scheduleOnRN } from 'react-native-worklets';
import { Settings } from '../src/components/Manage';
import { Back, EdgeBack, Screen, useUI } from '../src/components/ui';
import { CircularRevealViewport } from '../src/components/interactions';

export default function SettingsPage() {
  const { tr, reduce, c, routeOrigin, sheet } = useUI();
  const progress = useSharedValue(reduce ? 1 : 0);
  const started = React.useRef(false);
  const fallback = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const focused = useIsFocused();
  React.useEffect(() => {
    progress.value = reduce ? 1 : withTiming(1, { duration: 320, easing: Easing.bezier(0.22, 1, 0.36, 1) });
  }, [reduce]);
  React.useEffect(() => () => {
    if (fallback.current) clearTimeout(fallback.current);
  }, []);
  const navigateBack = () => {
    if (fallback.current) {
      clearTimeout(fallback.current);
      fallback.current = null;
    }
    started.current = false;
    router.canGoBack() ? router.back() : router.replace('/');
  };
  const back = () => {
    if (started.current) return;
    started.current = true;
    if (reduce) return navigateBack();
    if (fallback.current) clearTimeout(fallback.current);
    fallback.current = setTimeout(() => {
      fallback.current = null;
      navigateBack();
    }, 260);
    progress.value = withTiming(0, { duration: 220, easing: Easing.bezier(0.22, 1, 0.36, 1) }, (finished) => {
      if (finished === false || finished) scheduleOnRN(navigateBack);
    });
  };
  React.useEffect(() => {
    if (!focused || !!sheet) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      back();
      return true;
    });
    return () => subscription.remove();
  }, [focused, sheet, reduce]);
  return (
    <CircularRevealViewport active origin={routeOrigin ?? { x: 180, y: 640 }} progress={progress} rimColor={c.primary}>
    <Screen>
      <EdgeBack back={back}>
        <Back label={tr('设置', 'Settings')} action={back} />
        <Settings />
      </EdgeBack>
    </Screen>
    </CircularRevealViewport>
  );
}
