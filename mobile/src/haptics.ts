import * as Haptics from 'expo-haptics';

async function feedback(reduce: boolean | undefined, play: () => Promise<void>) {
  if (reduce) return;
  try {
    await play();
  } catch {
    // A device without haptics must still complete the action.
  }
}

export const hapticTick = (reduce?: boolean) => feedback(reduce, () => Haptics.selectionAsync());
export const hapticLight = (reduce?: boolean) =>
  feedback(reduce, () => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light));
export const hapticMedium = (reduce?: boolean) =>
  feedback(reduce, () => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium));
export const hapticSuccess = (reduce?: boolean) =>
  feedback(reduce, () => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success));
