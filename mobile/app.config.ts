import type { ExpoConfig } from 'expo/config';
const bundle = 'com.meridianworkbench.mobile';
const group = 'group.' + bundle;
const config: ExpoConfig = {
  name: 'Meridian',
  slug: 'meridian-mobile',
  version: '0.4.0',
  scheme: 'meridian',
  userInterfaceStyle: 'automatic',
  orientation: 'default',
  android: {
    package: bundle,
    edgeToEdgeEnabled: true,
    predictiveBackGestureEnabled: true,
  } as ExpoConfig['android'],
  ios: {
    bundleIdentifier: bundle,
    supportsTablet: true,
    entitlements: { 'com.apple.security.application-groups': [group] },
    infoPlist: {
      NSLocalNetworkUsageDescription: '连接你批准的 Meridian 桌面工作台，同步条目与阅读进度。',
      NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
      UIBackgroundModes: ['audio'],
    },
  },
  plugins: [
    'expo-router',
    ['expo-sqlite', { enableFTS: true }],
    [
      'expo-audio',
      { enableBackgroundPlayback: true, recordAudioAndroid: false, microphonePermission: false },
    ],
    'expo-video',
    'expo-secure-store',
    'expo-font',
    'expo-localization',
    'expo-asset',
    'expo-web-browser',
    [
      'expo-camera',
      { cameraPermission: '扫描 Meridian 桌面的单次配对二维码', recordAudioAndroid: false },
    ],
    [
      'expo-sharing',
      {
        ios: {
          enabled: true,
          extensionBundleIdentifier: bundle + '.share',
          appGroupId: group,
          activationRule: { supportsText: true, supportsWebUrlWithMaxCount: 1 },
        },
        android: { enabled: true, singleShareMimeTypes: ['text/*'] },
      },
    ],
    './plugins/withMeridian',
  ],
};
export default config;
