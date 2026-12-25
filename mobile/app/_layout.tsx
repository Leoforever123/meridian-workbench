import { Pair } from '../src/components/Manage';
import { Stack } from 'expo-router';
import { Provider } from '../src/components/ui';
export default function Layout() {
  return (
    <Provider Pair={Pair}>
      <Stack screenOptions={{ headerShown: false, gestureEnabled: true }} />
    </Provider>
  );
}
