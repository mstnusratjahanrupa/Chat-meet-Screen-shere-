import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';

interface ScreenSharePlugin {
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
}

const ScreenShare = registerPlugin<ScreenSharePlugin>('ScreenShare');

export function isNativeAndroidCapacitor(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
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
