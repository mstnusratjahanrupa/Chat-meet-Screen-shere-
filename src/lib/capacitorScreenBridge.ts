import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';

interface ScreenSharePlugin {
  getOrCreateDeviceId(): Promise<{ deviceId: string }>;
  consumePendingCallAction(): Promise<{ action?: string; callId?: string }>;
  ensureAudioPermission(): Promise<{ granted: boolean }>;
  ackFrame(): Promise<void>;
  startScreenShare(): Promise<{ started: boolean }>;
  stopScreenShare(): Promise<{ stopped: boolean }>;
  playRingtone(): Promise<void>;
  stopRingtone(): Promise<void>;
  addListener(
    eventName: 'screenFrame',
    listenerFunc: (data: { dataUrl: string; width: number; height: number }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'screenStopped',
    listenerFunc: () => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'nativeCallAction',
    listenerFunc: (data: { action: string; callId: string }) => void,
  ): Promise<PluginListenerHandle>;
}

const ScreenShare = registerPlugin<ScreenSharePlugin>('ScreenShare');

const DEVICE_STORAGE_KEY = 'chatmeet_device_id';
const DEVICE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function generateFallbackDeviceId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let suffix = '';
  for (let i = 0; i < 8; i++) {
    suffix += DEVICE_ALPHABET[bytes[i] % DEVICE_ALPHABET.length];
  }
  return `CM-${suffix}`;
}

export function isNativeAndroidCapacitor(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

export async function getOrCreateAppDeviceId(): Promise<string> {
  if (isNativeAndroidCapacitor()) {
    try {
      const res = await ScreenShare.getOrCreateDeviceId();
      if (res?.deviceId) {
        try {
          localStorage.setItem(DEVICE_STORAGE_KEY, res.deviceId);
        } catch {
          // Ignore storage quota
        }
        return res.deviceId;
      }
    } catch {
      // Fallback to localStorage below
    }
  }

  try {
    const existing = localStorage.getItem(DEVICE_STORAGE_KEY);
    if (existing && /^[a-zA-Z0-9_-]{8,64}$/.test(existing)) {
      return existing;
    }
    const created = generateFallbackDeviceId();
    localStorage.setItem(DEVICE_STORAGE_KEY, created);
    return created;
  } catch {
    return generateFallbackDeviceId();
  }
}

export async function consumePendingNativeCallAction(): Promise<{
  action?: string;
  callId?: string;
}> {
  if (!isNativeAndroidCapacitor()) return {};
  try {
    return await ScreenShare.consumePendingCallAction();
  } catch {
    return {};
  }
}

export async function subscribeNativeCallAction(
  onAction: (data: { action: string; callId: string }) => void,
): Promise<() => Promise<void>> {
  if (!isNativeAndroidCapacitor()) return async () => {};
  const handle = await ScreenShare.addListener('nativeCallAction', onAction);
  return async () => {
    await handle.remove().catch(() => {});
  };
}

export async function ensureNativeAudioPermission(): Promise<boolean> {
  if (!isNativeAndroidCapacitor()) return true;
  try {
    const res = await ScreenShare.ensureAudioPermission();
    return Boolean(res?.granted);
  } catch {
    return false;
  }
}

export async function startNativeRingtone(): Promise<void> {
  if (!isNativeAndroidCapacitor()) return;
  await ScreenShare.playRingtone().catch(() => {});
}

export async function stopNativeRingtone(): Promise<void> {
  if (!isNativeAndroidCapacitor()) return;
  await ScreenShare.stopRingtone().catch(() => {});
}

export interface CapacitorCaptureSession {
  stream: MediaStream;
  stop: () => Promise<void>;
}

export async function startCapacitorScreenCapture(
  onSystemStopped: () => void,
): Promise<CapacitorCaptureSession> {
  const canvas = document.createElement('canvas');
  canvas.width = 720;
  canvas.height = 1280;
  const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });

  if (ctx) {
    ctx.fillStyle = '#0B1120';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }

  const stream = canvas.captureStream(24);
  const [videoTrack] = stream.getVideoTracks();
  if (videoTrack && 'contentHint' in videoTrack) {
    videoTrack.contentHint = 'detail';
  }

  const requestCanvasFrame = () => {
    const trackWithRequest = videoTrack as (MediaStreamTrack & { requestFrame?: () => void }) | undefined;
    if (trackWithRequest && typeof trackWithRequest.requestFrame === 'function') {
      try {
        trackWithRequest.requestFrame();
      } catch {
        // Ignore if track ended
      }
    }
  };

  let active = true;
  let drawing = false;
  const img = new Image();

  const frameListener = await ScreenShare.addListener('screenFrame', ({ dataUrl, width, height }) => {
    if (!active || !ctx || drawing) {
      void ScreenShare.ackFrame().catch(() => {});
      return;
    }
    drawing = true;

    img.onload = () => {
      try {
        if (active) {
          if (width > 0 && height > 0 && (canvas.width !== width || canvas.height !== height)) {
            canvas.width = width;
            canvas.height = height;
          }
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          requestCanvasFrame();
        }
      } finally {
        drawing = false;
        void ScreenShare.ackFrame().catch(() => {});
      }
    };

    img.onerror = () => {
      drawing = false;
      void ScreenShare.ackFrame().catch(() => {});
    };

    img.src = dataUrl;
  });

  const stopListener = await ScreenShare.addListener('screenStopped', () => {
    if (!active) return;
    active = false;
    onSystemStopped();
  });

  try {
    await ScreenShare.startScreenShare();
  } catch (err) {
    active = false;
    await frameListener.remove().catch(() => {});
    await stopListener.remove().catch(() => {});
    throw err;
  }

  return {
    stream,
    stop: async () => {
      if (!active) return;
      active = false;
      await frameListener.remove().catch(() => {});
      await stopListener.remove().catch(() => {});
      await ScreenShare.stopScreenShare().catch(() => {});
    },
  };
}
