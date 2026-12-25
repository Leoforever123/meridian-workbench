import { Platform } from 'react-native';
import { router } from 'expo-router';
import { Settings } from '../src/components/Manage';
import { Back, EdgeBack, Screen, useUI } from '../src/components/ui';

export default function SettingsPage() {
  const { tr } = useUI();
  const back = () => (router.canGoBack() ? router.back() : router.replace('/'));
  return (
    <Screen>
      <EdgeBack enabled={Platform.OS === 'android'} edge={28} back={back}>
        <Back label={tr('设置', 'Settings')} action={back} />
        <Settings />
      </EdgeBack>
    </Screen>
  );
}
