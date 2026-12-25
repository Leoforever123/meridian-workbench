import { Pair } from '../src/components/Manage';
import { Stack } from 'expo-router';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { Provider, useUI } from '../src/components/ui';

function Navigation() {
  const { reduce } = useUI();
  return (
    <Stack
      screenOptions={{
        headerShown: false,
        gestureEnabled: true,
        fullScreenGestureEnabled: false,
        animation: reduce ? 'none' : 'slide_from_right',
        animationDuration: 230,
      }}
    />
  );
}
export default function Layout() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <Provider Pair={Pair}>
        <Navigation />
      </Provider>
    </GestureHandlerRootView>
  );
}
