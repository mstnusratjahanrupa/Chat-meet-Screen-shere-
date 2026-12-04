import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Maximize2,
  Mic,
  MicOff,
  Phone,
  PhoneCall,
  PhoneOff,
  Video,
  Volume2,
  VolumeX,
} from 'lucide-react';
import profileAvatar from './assets/images/profile_avatar_1796412221580.jpg';
import {
  consumePendingNativeCallAction,
  ensureNativeAudioPermission,
  getNativeSharingState,
  getOrCreateAppDeviceId,
  isNativeAndroidCapacitor,
  setNativeMicMuted,
  startNativeRingtone,
  startNativeScreenShareSession,
  stopNativeRingtone,
  stopNativeScreenShareSession,
  subscribeNativeCallAction,
  subscribeNativeSharingEvents,
} from './lib/capacitorScreenBridge';
import {
  connectFirestoreViewer,
  generatePeerId,
  registerDeviceProfile,
  startFirestoreBroadcast,
  subscribeAllDevices,
  subscribeDeviceProfile,
  updateDeviceCallState,
  type BroadcasterSession,
  type DeviceProfile,
  type ViewerConnection,
} from './lib/firebaseWebRtc';
import {
  createModulatedMicStream,
  createNaturalMicStream,
  type ModulatedMicSession,
} from './lib/voiceChanger';

const PROFILE_NAME = 'Israt Jahan';

interface NativeScreenJavascriptBridge {
  takePendingFramePacket: () => string;
  ackFrame: () => void;
  isMicMuted: () => boolean;
  onBroadcastReady: (roomCode: string) => void;
  onCallPhaseUpdated: (phase: string) => void;
  requestStopFromJs: () => void;
}

declare global {
  interface Window {
    AndroidNativeScreen?: NativeScreenJavascriptBridge;
    __onNativeScreenFrame?: () => void;
    __setNativeMicMuted?: (muted: boolean) => void;
  }
}

function RemoteAudioPlayer({ stream }: { stream: MediaStream }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.srcObject = stream;
    audio.volume = 0.85;
    audio.play().catch(() => {});

    const handleAddTrack = () => {
      audio.play().catch(() => {});
    };
    stream.addEventListener('addtrack', handleAddTrack);
    return () => {
      stream.removeEventListener('addtrack', handleAddTrack);
      audio.srcObject = null;
    };
  }, [stream]);

  return <audio ref={audioRef} autoPlay playsInline className="hidden" />;
}

function ProfileAvatar({ className = 'h-24 w-24' }: { className?: string }) {
  return (
    <div
      className={`${className} overflow-hidden rounded-full border-4 border-white bg-white shadow-md shrink-0`}
    >
      <img
        src="./my-logo.jpg"
        alt={PROFILE_NAME}
        onError={(e) => {
          if (e.currentTarget.dataset.fallbackApplied) return;
          e.currentTarget.dataset.fallbackApplied = '1';
          e.currentTarget.src = profileAvatar;
        }}
        className="h-full w-full object-cover"
      />
    </div>
  );
}

/**
 * Runs inside ScreenShareService's persistent offscreen WebView so WebRTC screen sharing
 * and two-way voice conversation continue uninterrupted even when the user completely closes the app.
 */
function HeadlessBroadcasterApp() {
  const [remoteAudioStreams, setRemoteAudioStreams] = useState<Record<string, MediaStream>>({});

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const deviceId = params.get('deviceId')?.trim() || '';
    const modeParam = params.get('mode') === 'live' ? 'live' : 'calling_web';
    const callId = params.get('callId')?.trim() || generatePeerId();

    const bridge = window.AndroidNativeScreen;
    if (!deviceId || !bridge) return;

    let active = true;
    let unsubProfile: (() => void) | null = null;
    let broadcastSession: BroadcasterSession | null = null;
    let micSession: ModulatedMicSession | null = null;
    let keepaliveTimer: number | null = null;
    let drawing = false;

    const canvas = document.createElement('canvas');
    canvas.width = 720;
    canvas.height = 1280;
    const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    if (ctx) {
      ctx.fillStyle = '#0B1120';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }

    const canvasStream = canvas.captureStream(24);
    const [videoTrack] = canvasStream.getVideoTracks();
    if (videoTrack && 'contentHint' in videoTrack) {
      videoTrack.contentHint = 'detail';
    }

    const requestCanvasFrame = () => {
      const trackWithRequest = videoTrack as
        | (MediaStreamTrack & { requestFrame?: () => void })
        | undefined;
      if (trackWithRequest && typeof trackWithRequest.requestFrame === 'function') {
        try {
          trackWithRequest.requestFrame();
        } catch {
          // Ignore if track stopped
        }
      }
    };

    const img = new Image();

    const processPendingFrame = () => {
      if (!active || !ctx || drawing) {
        bridge.ackFrame();
        return;
      }

      const packet = bridge.takePendingFramePacket();
      if (!packet) {
        bridge.ackFrame();
        return;
      }

      const firstSep = packet.indexOf('|');
      const secondSep = firstSep >= 0 ? packet.indexOf('|', firstSep + 1) : -1;
      if (firstSep < 0 || secondSep < 0) {
        bridge.ackFrame();
        return;
      }

      const width = Number(packet.slice(0, firstSep));
      const height = Number(packet.slice(firstSep + 1, secondSep));
      const dataUrl = packet.slice(secondSep + 1);

      if (!dataUrl) {
        bridge.ackFrame();
        return;
      }

      drawing = true;
      img.onload = () => {
        try {
          if (active) {
            if (
              width > 0 &&
              height > 0 &&
              (canvas.width !== width || canvas.height !== height)
            ) {
              canvas.width = width;
              canvas.height = height;
            }
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            requestCanvasFrame();
          }
        } finally {
          drawing = false;
          bridge.ackFrame();
        }
      };

      img.onerror = () => {
        drawing = false;
        bridge.ackFrame();
      };

      img.src = dataUrl;
    };

    window.__onNativeScreenFrame = processPendingFrame;
    window.__setNativeMicMuted = (muted: boolean) => {
      if (micSession) {
        micSession.setMuted(Boolean(muted));
      }
    };

    keepaliveTimer = window.setInterval(() => {
      if (!active) return;
      requestCanvasFrame();
    }, 850);

    const stopAllAndNotifyNative = async (notifyService: boolean) => {
      if (!active) return;
      active = false;
      window.__onNativeScreenFrame = undefined;
      window.__setNativeMicMuted = undefined;

      if (keepaliveTimer !== null) {
        window.clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }

      unsubProfile?.();
      unsubProfile = null;

      const currentMic = micSession;
      micSession = null;
      if (currentMic) {
        await currentMic.stop().catch(() => {});
      }

      const currentSession = broadcastSession;
      broadcastSession = null;
      if (currentSession) {
        await currentSession.stop().catch(() => {});
      }

      for (const t of canvasStream.getTracks()) {
        t.stop();
      }

      if (notifyService) {
        bridge.requestStopFromJs();
      }
    };

    const start = async () => {
      processPendingFrame();

      try {
        // App spoken voice -> Website uses clean natural voice + WebRTC hardware AEC
        micSession = await createNaturalMicStream();
        if (bridge.isMicMuted()) {
          micSession.setMuted(true);
        }
      } catch {
        micSession = null;
      }

      if (!active) {
        await micSession?.stop().catch(() => {});
        return;
      }

      const combinedStream = new MediaStream(canvasStream.getVideoTracks());
      if (micSession?.track) {
        combinedStream.addTrack(micSession.track);
      }

      try {
        await registerDeviceProfile(deviceId, PROFILE_NAME).catch(() => {});

        broadcastSession = await startFirestoreBroadcast(combinedStream, {
          onRemoteAudioStream: (viewerId, viewerAudioStream) => {
            if (!active) return;
            setRemoteAudioStreams((prev) => ({ ...prev, [viewerId]: viewerAudioStream }));
          },
          onRemoteAudioRemoved: (viewerId) => {
            if (!active) return;
            setRemoteAudioStreams((prev) => {
              if (!prev[viewerId]) return prev;
              const next = { ...prev };
              delete next[viewerId];
              return next;
            });
          },
        });

        if (!active) {
          await broadcastSession.stop().catch(() => {});
          return;
        }

        await updateDeviceCallState(deviceId, {
          callState: modeParam,
          activeRoomId: broadcastSession.roomCode,
          callId,
          name: PROFILE_NAME,
        });

        if (!active) return;
        bridge.onBroadcastReady(broadcastSession.roomCode);

        // Subscribe ONLY after writing our active state so a stale pre-call 'idle' doc doesn't stop us
        unsubProfile = subscribeDeviceProfile(deviceId, (profile) => {
          if (!active || !profile) return;

          if (profile.callState === 'live') {
            bridge.onCallPhaseUpdated('live');
          } else if (
            profile.callState === 'idle' ||
            profile.callState === 'declined' ||
            profile.callState === 'cancelled'
          ) {
            void stopAllAndNotifyNative(true);
          }
        });
      } catch {
        await stopAllAndNotifyNative(true);
      }
    };

    void start();

    return () => {
      void stopAllAndNotifyNative(false);
    };
  }, []);

  return (
    <>
      {Object.entries(remoteAudioStreams).map(([viewerId, audioStream]) => (
        <RemoteAudioPlayer key={viewerId} stream={audioStream} />
      ))}
    </>
  );
}

function AndroidPresenterApp() {
  const [deviceId, setDeviceId] = useState<string>('');
  const [sharingActive, setSharingActive] = useState(false);
  const [callPhase, setCallPhase] = useState<'calling_web' | 'live'>('calling_web');
  const [micMuted, setMicMuted] = useState(false);
  const [hasMic, setHasMic] = useState(true);
  const [videoFallback, setVideoFallback] = useState(false);
  const [incomingCall, setIncomingCall] = useState<{ callId: string; name: string } | null>(null);

  const callVideoRef = useRef<HTMLVideoElement | null>(null);
  const deviceIdRef = useRef<string>('');
  const sharingActiveRef = useRef(false);

  useEffect(() => {
    sharingActiveRef.current = sharingActive;
  }, [sharingActive]);

  const stopRingtoneFeedback = useCallback((dismissCallId?: string) => {
    void stopNativeRingtone(dismissCallId);
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(0);
    }
  }, []);

  const stopSharing = useCallback(
    async (nextDeviceState: 'idle' | 'declined' = 'idle') => {
      stopRingtoneFeedback();
      await stopNativeScreenShareSession();

      const currentId = deviceIdRef.current;
      if (currentId) {
        await updateDeviceCallState(currentId, {
          callState: nextDeviceState,
          activeRoomId: '',
          callId: '',
        }).catch(() => {});
      }

      setMicMuted(false);
      setCallPhase('calling_web');
      setSharingActive(false);
    },
    [stopRingtoneFeedback],
  );

  const startCallAndShareScreen = useCallback(
    async (mode: 'calling_web' | 'live', existingCallId?: string) => {
      stopRingtoneFeedback();
      if (sharingActiveRef.current) return;

      const currentId = deviceIdRef.current || (await getOrCreateAppDeviceId());
      deviceIdRef.current = currentId;
      setDeviceId(currentId);

      try {
        const micGranted = await ensureNativeAudioPermission();
        setHasMic(micGranted);

        const targetCallId = existingCallId || generatePeerId();
        await startNativeScreenShareSession(mode, targetCallId);

        setVideoFallback(false);
        setMicMuted(false);
        setCallPhase(mode);
        setSharingActive(true);
      } catch {
        // User cancelled screen capture permission prompt or start failed
      }
    },
    [stopRingtoneFeedback],
  );

  const handleAcceptIncomingCall = useCallback(
    async (callIdOverride?: string) => {
      const targetCallId = callIdOverride ?? incomingCall?.callId ?? generatePeerId();
      setIncomingCall(null);
      stopRingtoneFeedback(targetCallId);
      await startCallAndShareScreen('live', targetCallId);
    },
    [incomingCall, startCallAndShareScreen, stopRingtoneFeedback],
  );

  const handleDeclineIncomingCall = useCallback(async () => {
    const declinedCallId = incomingCall?.callId;
    setIncomingCall(null);
    stopRingtoneFeedback(declinedCallId);
    const currentId = deviceIdRef.current;
    if (currentId) {
      await updateDeviceCallState(currentId, {
        callState: 'declined',
        activeRoomId: '',
        callId: '',
      }).catch(() => {});
    }
  }, [incomingCall, stopRingtoneFeedback]);

  useEffect(() => {
    let active = true;
    let unsubProfile: (() => void) | null = null;
    let unsubNativeAction: (() => Promise<void>) | null = null;
    let unsubSharingEvents: (() => Promise<void>) | null = null;

    const init = async () => {
      const id = await getOrCreateAppDeviceId();
      if (!active) return;
      deviceIdRef.current = id;
      setDeviceId(id);

      const micGranted = await ensureNativeAudioPermission().catch(() => false);
      if (active) {
        setHasMic(micGranted);
      }
      await registerDeviceProfile(id, PROFILE_NAME).catch(() => {});

      const initialNativeState = await getNativeSharingState();
      if (!active) return;
      if (initialNativeState.active) {
        setSharingActive(true);
        setCallPhase(initialNativeState.callPhase);
        setMicMuted(initialNativeState.micMuted);
      }

      unsubSharingEvents = await subscribeNativeSharingEvents({
        onStateChanged: (nextState) => {
          if (!active) return;
          setSharingActive(nextState.active);
          if (nextState.active) {
            setCallPhase(nextState.callPhase);
            setMicMuted(nextState.micMuted);
          }
        },
        onStopped: () => {
          if (!active) return;
          setSharingActive(false);
          setMicMuted(false);
          setCallPhase('calling_web');
        },
      });

      const pending = await consumePendingNativeCallAction();
      if (!active) return;
      if (pending.action === 'accept') {
        void handleAcceptIncomingCall(pending.callId || undefined);
      }

      unsubNativeAction = await subscribeNativeCallAction((data) => {
        if (!active) return;
        if (data.action === 'accept') {
          void handleAcceptIncomingCall(data.callId || undefined);
        }
      });

      unsubProfile = subscribeDeviceProfile(id, (profile) => {
        if (!active || !profile) return;

        if (profile.callState === 'ringing_device' && !sharingActiveRef.current) {
          setIncomingCall({ callId: profile.callId || 'ring', name: profile.name });
          void startNativeRingtone();
          if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
            navigator.vibrate([450, 250, 450, 250, 450]);
          }
        } else {
          setIncomingCall(null);
          stopRingtoneFeedback();

          if (profile.callState === 'live' && sharingActiveRef.current) {
            setCallPhase('live');
          }
        }
      });
    };

    void init();

    return () => {
      active = false;
      unsubProfile?.();
      if (unsubNativeAction) {
        void unsubNativeAction();
      }
      if (unsubSharingEvents) {
        void unsubSharingEvents();
      }
      stopRingtoneFeedback();
    };
  }, [handleAcceptIncomingCall, stopRingtoneFeedback]);

  useEffect(() => {
    const vid = callVideoRef.current;
    if (!vid || !sharingActive) return;
    vid.muted = true;
    vid.volume = 0;
    vid.play().catch(() => {});
  }, [sharingActive, videoFallback]);

  const toggleMic = useCallback(async () => {
    if (!hasMic) {
      const granted = await ensureNativeAudioPermission();
      setHasMic(granted);
      if (!granted) return;
    }
    const nextMuted = !micMuted;
    const confirmed = await setNativeMicMuted(nextMuted);
    setMicMuted(confirmed);
  }, [hasMic, micMuted]);

  if (sharingActive) {
    return (
      <main className="relative h-[100dvh] w-full overflow-hidden bg-[#0B1120] text-white">
        {/* Video call frame: plays public/my-video.mp4 strictly muted while persistent service shares screen */}
        {!videoFallback ? (
          <video
            ref={callVideoRef}
            src="./my-video.mp4"
            autoPlay
            loop
            muted
            playsInline
            onError={() => setVideoFallback(true)}
            className="h-full w-full object-cover"
          />
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-4 bg-[#0B1120] p-6">
            <ProfileAvatar className="h-28 w-28" />
            <p className="text-xl font-bold tracking-tight">{PROFILE_NAME}</p>
          </div>
        )}

        <div className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-between bg-gradient-to-b from-black/70 to-transparent px-5 pt-6 pb-10">
          <div className="flex items-center gap-3">
            <ProfileAvatar className="h-11 w-11 border-2" />
            <div>
              <p className="text-base font-semibold leading-tight">{PROFILE_NAME}</p>
              <p className="text-xs font-mono text-white/75">
                {callPhase === 'calling_web' ? 'Calling...' : deviceId}
              </p>
            </div>
          </div>
        </div>

        <div className="absolute inset-x-0 bottom-8 flex items-center justify-center gap-5">
          <button
            type="button"
            onClick={() => void toggleMic()}
            aria-label={!hasMic || micMuted ? 'Unmute mic' : 'Mute mic'}
            className={`flex h-14 w-14 items-center justify-center rounded-full backdrop-blur-md transition-colors cursor-pointer ${
              !hasMic || micMuted
                ? 'bg-white/20 text-white hover:bg-white/30'
                : 'bg-blue-600 text-white hover:bg-blue-700'
            }`}
          >
            {!hasMic || micMuted ? <MicOff className="h-6 w-6" /> : <Mic className="h-6 w-6" />}
          </button>

          <button
            type="button"
            onClick={() => void stopSharing('idle')}
            aria-label="End Call"
            className="flex h-16 w-16 items-center justify-center rounded-full bg-red-600 text-white shadow-lg hover:bg-red-700 active:scale-95 transition-all cursor-pointer"
          >
            <PhoneOff className="h-7 w-7" />
          </button>
        </div>
      </main>
    );
  }

  if (incomingCall) {
    return (
      <main className="min-h-[100dvh] bg-[#0B1120] text-white flex flex-col items-center justify-center p-6 gap-10">
        <div className="flex flex-col items-center gap-4">
          <ProfileAvatar className="h-24 w-24" />
          <div className="text-center">
            <p className="text-xl font-bold tracking-tight">{incomingCall.name}</p>
            <p className="mt-1 text-sm text-emerald-400 font-medium">Incoming Video Call</p>
            {deviceId && <p className="mt-1 text-xs font-mono text-white/60">{deviceId}</p>}
          </div>
        </div>

        <div className="flex items-center gap-8">
          <button
            type="button"
            onClick={() => void handleDeclineIncomingCall()}
            aria-label="Decline"
            className="flex h-16 w-16 items-center justify-center rounded-full bg-red-600 text-white hover:bg-red-700 transition-colors cursor-pointer"
          >
            <PhoneOff className="h-7 w-7" />
          </button>
          <button
            type="button"
            onClick={() => void handleAcceptIncomingCall()}
            aria-label="Receive"
            className="flex h-16 w-16 items-center justify-center rounded-full bg-emerald-600 text-white hover:bg-emerald-700 transition-colors cursor-pointer"
          >
            <Phone className="h-7 w-7" />
          </button>
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-[100dvh] bg-[#F7F8FA] flex flex-col items-center justify-center p-6 gap-6">
      <div className="flex flex-col items-center gap-3">
        <ProfileAvatar className="h-24 w-24" />
        <h1 className="text-xl font-bold tracking-tight text-slate-900">{PROFILE_NAME}</h1>
        {deviceId && (
          <p className="text-xs font-mono font-medium text-slate-500">{deviceId}</p>
        )}
      </div>

      <button
        type="button"
        onClick={() => void startCallAndShareScreen('calling_web')}
        className="inline-flex min-h-[56px] items-center gap-3 rounded-2xl bg-blue-600 px-8 py-4 text-base font-semibold text-white shadow-sm hover:bg-blue-700 active:scale-[0.99] transition-all cursor-pointer whitespace-nowrap"
      >
        <Video className="h-5 w-5" />
        <span>Video call</span>
      </button>
    </main>
  );
}

function PublicViewerApp() {
  const [devices, setDevices] = useState<DeviceProfile[]>([]);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [isLive, setIsLive] = useState(false);
  const [muted, setMuted] = useState(true);
  const [micActive, setMicActive] = useState(false);
  const [activeDevice, setActiveDevice] = useState<DeviceProfile | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const connRef = useRef<ViewerConnection | null>(null);
  const connectedRoomIdRef = useRef<string | null>(null);
  const callingDeviceIdRef = useRef<string | null>(null);
  const activeDeviceIdRef = useRef<string | null>(null);
  const femaleMicRef = useRef<ModulatedMicSession | null>(null);

  const stopFemaleMic = useCallback(async () => {
    const current = femaleMicRef.current;
    femaleMicRef.current = null;
    setMicActive(false);
    if (connRef.current) {
      await connRef.current.setLocalAudioTrack(null).catch(() => {});
    }
    if (current) {
      await current.stop().catch(() => {});
    }
  }, []);

  const ensureFemaleMic = useCallback(async (): Promise<MediaStreamTrack | null> => {
    if (femaleMicRef.current) {
      femaleMicRef.current.setMuted(false);
      setMicActive(true);
      if (connRef.current && femaleMicRef.current.track) {
        await connRef.current.setLocalAudioTrack(femaleMicRef.current.track);
      }
      return femaleMicRef.current.track;
    }

    try {
      // Website voice -> heard in Female voice on the Android phone
      const micSession = await createModulatedMicStream('female');
      femaleMicRef.current = micSession;
      setMicActive(true);
      if (connRef.current && micSession.track) {
        await connRef.current.setLocalAudioTrack(micSession.track);
      }
      return micSession.track;
    } catch {
      setMicActive(false);
      return null;
    }
  }, []);

  const disconnectViewer = useCallback(async () => {
    connectedRoomIdRef.current = null;
    activeDeviceIdRef.current = null;
    setActiveDevice(null);
    setRemoteStream(null);
    setIsLive(false);
    const conn = connRef.current;
    connRef.current = null;
    if (conn) {
      await conn.disconnect().catch(() => {});
    }
    await stopFemaleMic();
  }, [stopFemaleMic]);

  const connectToRoom = useCallback(
    async (roomCode: string, device?: DeviceProfile | null) => {
      const normalized = roomCode.trim().toUpperCase();
      if (!normalized) return;
      if (connectedRoomIdRef.current === normalized && connRef.current) {
        return;
      }

      if (connRef.current) {
        await connRef.current.disconnect().catch(() => {});
        connRef.current = null;
      }
      connectedRoomIdRef.current = normalized;
      activeDeviceIdRef.current = device?.deviceId ?? null;
      setActiveDevice(device ?? null);

      if (!femaleMicRef.current && navigator.permissions?.query) {
        try {
          const perm = await navigator.permissions.query({
            name: 'microphone' as PermissionName,
          });
          if (perm.state === 'granted') {
            await ensureFemaleMic();
          }
        } catch {
          // Permissions API unavailable
        }
      }

      try {
        const conn = await connectFirestoreViewer(normalized, {
          getLocalAudioTrack: () =>
            femaleMicRef.current && !femaleMicRef.current.isMuted()
              ? femaleMicRef.current.track
              : null,
          onStream: (stream) => {
            setRemoteStream(stream);
            setIsLive(true);
            callingDeviceIdRef.current = null;
          },
          onEnded: () => {
            if (connectedRoomIdRef.current === normalized) {
              void disconnectViewer();
            }
          },
          onNotFound: () => {
            if (connectedRoomIdRef.current === normalized) {
              void disconnectViewer();
            }
          },
          onError: () => {
            if (connectedRoomIdRef.current === normalized) {
              void disconnectViewer();
            }
          },
        });
        connRef.current = conn;
      } catch {
        connectedRoomIdRef.current = null;
        setIsLive(false);
      }
    },
    [disconnectViewer, ensureFemaleMic],
  );

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const urlRoom = params.get('room')?.trim().toUpperCase().slice(0, 6);

    if (urlRoom) {
      void connectToRoom(urlRoom);
      return () => {
        void disconnectViewer();
      };
    }

    const unsubDevices = subscribeAllDevices((list) => {
      setDevices(list);

      // If Website is calling a specific deviceId and that device just answered -> connect live!
      const callingId = callingDeviceIdRef.current;
      if (callingId) {
        const target = list.find((d) => d.deviceId === callingId);
        if (target && target.callState === 'live' && target.activeRoomId) {
          void connectToRoom(target.activeRoomId, target);
          return;
        }
        if (target && (target.callState === 'declined' || target.callState === 'idle')) {
          callingDeviceIdRef.current = null;
          void stopFemaleMic();
        }
      }

      // Keep active connection synced if its device explicitly stopped
      const currentActiveId = activeDeviceIdRef.current;
      if (currentActiveId) {
        const currentDev = list.find((d) => d.deviceId === currentActiveId);
        if (
          !currentDev ||
          currentDev.callState === 'idle' ||
          currentDev.callState === 'declined' ||
          currentDev.callState === 'cancelled' ||
          !currentDev.activeRoomId
        ) {
          void disconnectViewer();
        }
      }
    });

    return () => {
      unsubDevices();
      void disconnectViewer();
    };
  }, [connectToRoom, disconnectViewer, stopFemaleMic]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (remoteStream) {
      video.srcObject = remoteStream;
      video.play().catch(() => {});

      const handleAddTrack = () => {
        video.play().catch(() => {});
      };
      remoteStream.addEventListener('addtrack', handleAddTrack);
      return () => {
        remoteStream.removeEventListener('addtrack', handleAddTrack);
      };
    } else {
      video.srcObject = null;
    }
  }, [remoteStream]);

  const handleCallDevice = async (device: DeviceProfile) => {
    callingDeviceIdRef.current = device.deviceId;
    setMuted(false);
    await ensureFemaleMic();
    await updateDeviceCallState(device.deviceId, {
      callState: 'ringing_device',
      activeRoomId: '',
      callId: generatePeerId(),
    }).catch(() => {});
  };

  const handleCancelRing = async (device: DeviceProfile) => {
    callingDeviceIdRef.current = null;
    await stopFemaleMic();
    await updateDeviceCallState(device.deviceId, {
      callState: 'cancelled',
      activeRoomId: '',
      callId: '',
    }).catch(() => {});
  };

  const handleAcceptDeviceCall = async (device: DeviceProfile) => {
    if (!device.activeRoomId) return;
    setMuted(false);
    await ensureFemaleMic();
    await updateDeviceCallState(device.deviceId, {
      callState: 'live',
      activeRoomId: device.activeRoomId,
      callId: device.callId || generatePeerId(),
    }).catch(() => {});
    await connectToRoom(device.activeRoomId, device);
  };

  const handleDeclineDeviceCall = async (device: DeviceProfile) => {
    await updateDeviceCallState(device.deviceId, {
      callState: 'declined',
      activeRoomId: '',
      callId: '',
    }).catch(() => {});
  };

  const handleEndLiveCall = async () => {
    const targetId = activeDeviceIdRef.current;
    await disconnectViewer();
    if (targetId) {
      await updateDeviceCallState(targetId, {
        callState: 'idle',
        activeRoomId: '',
        callId: '',
      }).catch(() => {});
    }
  };

  const handleToggleMic = async () => {
    if (femaleMicRef.current) {
      const nextActive = femaleMicRef.current.isMuted();
      femaleMicRef.current.setMuted(!nextActive);
      setMicActive(nextActive);
      if (nextActive) {
        setMuted(false);
        if (connRef.current && femaleMicRef.current.track) {
          await connRef.current.setLocalAudioTrack(femaleMicRef.current.track);
        }
      }
      return;
    }

    const track = await ensureFemaleMic();
    if (track) {
      setMuted(false);
    }
  };

  const handleFullscreen = () => {
    const el = stageRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      el.requestFullscreen().catch(() => {});
    }
  };

  if (isLive && remoteStream) {
    return (
      <main className="min-h-[100dvh] bg-[#0B1120] flex items-center justify-center">
        <div ref={stageRef} className="relative h-[100dvh] w-full flex items-center justify-center">
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted={muted}
            className="h-full w-full object-contain"
          />

          {activeDevice && (
            <div className="absolute top-5 left-5 flex items-center gap-2.5 rounded-full bg-black/60 px-3.5 py-2 text-white backdrop-blur-sm">
              <ProfileAvatar className="h-7 w-7 border" />
              <span className="text-xs font-semibold">{activeDevice.name}</span>
              <span className="text-[11px] font-mono text-white/75">
                {activeDevice.deviceId}
              </span>
            </div>
          )}

          <div className="absolute bottom-5 right-5 flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => void handleToggleMic()}
              aria-label={micActive ? 'Mute microphone' : 'Unmute microphone'}
              className={`flex h-12 w-12 items-center justify-center rounded-full text-white backdrop-blur-sm transition-colors cursor-pointer ${
                micActive
                  ? 'bg-emerald-600/90 hover:bg-emerald-600'
                  : 'bg-black/60 hover:bg-black/80'
              }`}
            >
              {micActive ? <Mic className="h-5 w-5" /> : <MicOff className="h-5 w-5" />}
            </button>
            <button
              type="button"
              onClick={() => setMuted((prev) => !prev)}
              aria-label={muted ? 'Unmute' : 'Mute'}
              className="flex h-12 w-12 items-center justify-center rounded-full bg-black/60 text-white backdrop-blur-sm hover:bg-black/80 transition-colors cursor-pointer"
            >
              {muted ? <VolumeX className="h-5 w-5" /> : <Volume2 className="h-5 w-5" />}
            </button>
            <button
              type="button"
              onClick={handleFullscreen}
              aria-label="Fullscreen"
              className="flex h-12 w-12 items-center justify-center rounded-full bg-black/60 text-white backdrop-blur-sm hover:bg-black/80 transition-colors cursor-pointer"
            >
              <Maximize2 className="h-5 w-5" />
            </button>
            <button
              type="button"
              onClick={() => void handleEndLiveCall()}
              aria-label="End Call"
              className="flex h-12 w-12 items-center justify-center rounded-full bg-red-600 text-white hover:bg-red-700 transition-colors cursor-pointer"
            >
              <PhoneOff className="h-5 w-5" />
            </button>
          </div>
        </div>
      </main>
    );
  }

  const incomingFromApp = devices.find((d) => d.callState === 'calling_web' && d.activeRoomId);

  if (incomingFromApp) {
    return (
      <main className="min-h-[100dvh] bg-[#0B1120] text-white flex flex-col items-center justify-center p-6 gap-10">
        <div className="flex flex-col items-center gap-4 text-center">
          <ProfileAvatar className="h-24 w-24" />
          <div>
            <h1 className="text-xl font-bold tracking-tight">{incomingFromApp.name}</h1>
            <p className="mt-1 text-sm text-emerald-400 font-medium">Incoming Video Call</p>
            <p className="mt-1 text-xs font-mono text-white/70">{incomingFromApp.deviceId}</p>
          </div>
        </div>

        <div className="flex items-center gap-8">
          <button
            type="button"
            onClick={() => void handleDeclineDeviceCall(incomingFromApp)}
            aria-label="Decline"
            className="flex h-16 w-16 items-center justify-center rounded-full bg-red-600 text-white hover:bg-red-700 transition-colors cursor-pointer"
          >
            <PhoneOff className="h-7 w-7" />
          </button>
          <button
            type="button"
            onClick={() => void handleAcceptDeviceCall(incomingFromApp)}
            aria-label="Receive"
            className="flex h-16 w-16 items-center justify-center rounded-full bg-emerald-600 text-white hover:bg-emerald-700 transition-colors cursor-pointer"
          >
            <Phone className="h-7 w-7" />
          </button>
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-[100dvh] bg-[#F7F8FA] flex items-center justify-center p-6">
      <div className="w-full max-w-md space-y-3">
        {devices.length === 0 ? (
          <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center">
            <ProfileAvatar className="mx-auto h-16 w-16" />
            <p className="mt-4 text-sm font-medium text-slate-600">
              Open Chat meet on your phone to connect
            </p>
          </div>
        ) : (
          devices.map((device) => {
            const isRinging = device.callState === 'ringing_device';
            const isDeviceLive = device.callState === 'live' && Boolean(device.activeRoomId);

            return (
              <div
                key={device.deviceId}
                className="flex items-center justify-between gap-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"
              >
                <div className="flex min-w-0 items-center gap-3.5">
                  <ProfileAvatar className="h-14 w-14 border-2" />
                  <div className="min-w-0">
                    <p className="truncate text-base font-bold text-slate-900">{device.name}</p>
                    <p className="truncate text-xs font-mono text-slate-500">{device.deviceId}</p>
                  </div>
                </div>

                {isRinging ? (
                  <button
                    type="button"
                    onClick={() => void handleCancelRing(device)}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-red-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-red-700 transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <PhoneOff className="h-4 w-4" />
                    <span>Cancel</span>
                  </button>
                ) : isDeviceLive ? (
                  <button
                    type="button"
                    onClick={() => void handleAcceptDeviceCall(device)}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-700 transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <Video className="h-4 w-4" />
                    <span>Join</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleCallDevice(device)}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-emerald-700 transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <PhoneCall className="h-4 w-4" />
                    <span>Call</span>
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>
    </main>
  );
}

export default function App() {
  const isHeadlessBroadcaster =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('headlessBroadcaster') === '1';

  if (isHeadlessBroadcaster) {
    return <HeadlessBroadcasterApp />;
  }
  if (isNativeAndroidCapacitor()) {
    return <AndroidPresenterApp />;
  }
  return <PublicViewerApp />;
}
