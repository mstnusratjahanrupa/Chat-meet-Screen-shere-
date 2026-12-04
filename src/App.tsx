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
  getOrCreateAppDeviceId,
  isNativeAndroidCapacitor,
  startCapacitorScreenCapture,
  startNativeRingtone,
  stopNativeRingtone,
  subscribeNativeCallAction,
  type CapacitorCaptureSession,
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
import { createModulatedMicStream, type ModulatedMicSession } from './lib/voiceChanger';

const PROFILE_NAME = 'Israt Jahan';

function RemoteAudioPlayer({ stream }: { stream: MediaStream }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.srcObject = stream;
    audio.volume = 1;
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

function AndroidPresenterApp() {
  const [deviceId, setDeviceId] = useState<string>('');
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [callPhase, setCallPhase] = useState<'idle' | 'calling_web' | 'live'>('idle');
  const [micMuted, setMicMuted] = useState(false);
  const [hasMic, setHasMic] = useState(false);
  const [videoFallback, setVideoFallback] = useState(false);
  const [remoteAudioStreams, setRemoteAudioStreams] = useState<Record<string, MediaStream>>({});
  const [incomingCall, setIncomingCall] = useState<{ callId: string; name: string } | null>(null);

  const callVideoRef = useRef<HTMLVideoElement | null>(null);
  const sessionRef = useRef<BroadcasterSession | null>(null);
  const nativeCaptureRef = useRef<CapacitorCaptureSession | null>(null);
  const activeStreamRef = useRef<MediaStream | null>(null);
  const micSessionRef = useRef<ModulatedMicSession | null>(null);
  const deviceIdRef = useRef<string>('');

  const stopRingtoneFeedback = useCallback(() => {
    void stopNativeRingtone();
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(0);
    }
  }, []);

  const stopSharing = useCallback(
    async (nextDeviceState: 'idle' | 'declined' = 'idle') => {
      stopRingtoneFeedback();

      const activeMic = micSessionRef.current;
      micSessionRef.current = null;
      if (activeMic) {
        await activeMic.stop().catch(() => {});
      }

      const activeNative = nativeCaptureRef.current;
      nativeCaptureRef.current = null;
      if (activeNative) {
        await activeNative.stop().catch(() => {});
      }

      const activeSession = sessionRef.current;
      sessionRef.current = null;
      if (activeSession) {
        await activeSession.stop().catch(() => {});
      }

      if (activeStreamRef.current) {
        for (const track of activeStreamRef.current.getTracks()) {
          track.stop();
        }
        activeStreamRef.current = null;
      }

      const currentId = deviceIdRef.current;
      if (currentId) {
        await updateDeviceCallState(currentId, {
          callState: nextDeviceState,
          activeRoomId: '',
          callId: '',
        }).catch(() => {});
      }

      setRemoteAudioStreams({});
      setHasMic(false);
      setMicMuted(false);
      setCallPhase('idle');
      setStream(null);
    },
    [stopRingtoneFeedback],
  );

  const startCallAndShareScreen = useCallback(
    async (mode: 'calling_web' | 'live', existingCallId?: string) => {
      stopRingtoneFeedback();
      if (activeStreamRef.current) return;

      const currentId = deviceIdRef.current || (await getOrCreateAppDeviceId());
      deviceIdRef.current = currentId;
      setDeviceId(currentId);

      try {
        await ensureNativeAudioPermission();

        const nativeSession = await startCapacitorScreenCapture(() => {
          void stopSharing('idle');
        });
        nativeCaptureRef.current = nativeSession;

        let maleMicSession: ModulatedMicSession | null = null;
        try {
          // App spoken audio -> heard in Male voice on Website
          maleMicSession = await createModulatedMicStream('male');
          micSessionRef.current = maleMicSession;
          setHasMic(true);
          setMicMuted(false);
        } catch {
          setHasMic(false);
        }

        const combinedStream = new MediaStream(nativeSession.stream.getVideoTracks());
        if (maleMicSession?.track) {
          combinedStream.addTrack(maleMicSession.track);
        }

        activeStreamRef.current = combinedStream;

        const [videoTrack] = combinedStream.getVideoTracks();
        if (videoTrack) {
          videoTrack.addEventListener('ended', () => {
            void stopSharing('idle');
          });
        }

        setVideoFallback(false);
        setCallPhase(mode);
        setStream(combinedStream);

        const session = await startFirestoreBroadcast(combinedStream, {
          onRemoteAudioStream: (viewerId, viewerAudioStream) => {
            setRemoteAudioStreams((prev) => ({ ...prev, [viewerId]: viewerAudioStream }));
          },
          onRemoteAudioRemoved: (viewerId) => {
            setRemoteAudioStreams((prev) => {
              if (!prev[viewerId]) return prev;
              const next = { ...prev };
              delete next[viewerId];
              return next;
            });
          },
        });
        sessionRef.current = session;

        await updateDeviceCallState(currentId, {
          callState: mode,
          activeRoomId: session.roomCode,
          callId: existingCallId || generatePeerId(),
          name: PROFILE_NAME,
        });
      } catch {
        await stopSharing('idle');
      }
    },
    [stopRingtoneFeedback, stopSharing],
  );

  const handleAcceptIncomingCall = useCallback(
    async (callIdOverride?: string) => {
      const targetCallId = callIdOverride ?? incomingCall?.callId ?? generatePeerId();
      setIncomingCall(null);
      stopRingtoneFeedback();
      await startCallAndShareScreen('live', targetCallId);
    },
    [incomingCall, startCallAndShareScreen, stopRingtoneFeedback],
  );

  const handleDeclineIncomingCall = useCallback(async () => {
    setIncomingCall(null);
    stopRingtoneFeedback();
    const currentId = deviceIdRef.current;
    if (currentId) {
      await updateDeviceCallState(currentId, {
        callState: 'declined',
        activeRoomId: '',
        callId: '',
      }).catch(() => {});
    }
  }, [stopRingtoneFeedback]);

  useEffect(() => {
    let active = true;
    let unsubProfile: (() => void) | null = null;
    let unsubNativeAction: (() => Promise<void>) | null = null;

    const init = async () => {
      const id = await getOrCreateAppDeviceId();
      if (!active) return;
      deviceIdRef.current = id;
      setDeviceId(id);

      await ensureNativeAudioPermission().catch(() => {});
      await registerDeviceProfile(id, PROFILE_NAME).catch(() => {});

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

        if (profile.callState === 'ringing_device' && !activeStreamRef.current) {
          setIncomingCall({ callId: profile.callId || 'ring', name: profile.name });
          void startNativeRingtone();
          if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
            navigator.vibrate([450, 250, 450, 250, 450]);
          }
        } else {
          setIncomingCall(null);
          stopRingtoneFeedback();

          if (profile.callState === 'live' && activeStreamRef.current) {
            setCallPhase('live');
          } else if (
            (profile.callState === 'declined' ||
              profile.callState === 'cancelled' ||
              profile.callState === 'idle') &&
            activeStreamRef.current
          ) {
            void stopSharing('idle');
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
      stopRingtoneFeedback();
    };
  }, [handleAcceptIncomingCall, stopRingtoneFeedback, stopSharing]);

  useEffect(() => {
    const vid = callVideoRef.current;
    if (!vid || !stream) return;
    vid.muted = true;
    vid.volume = 0;
    vid.play().catch(() => {});
  }, [stream, videoFallback]);

  useEffect(() => {
    return () => {
      void stopSharing('idle');
    };
  }, [stopSharing]);

  const toggleMic = useCallback(async () => {
    if (micSessionRef.current) {
      const nextMuted = !micSessionRef.current.isMuted();
      micSessionRef.current.setMuted(nextMuted);
      setMicMuted(nextMuted);
      return;
    }

    try {
      await ensureNativeAudioPermission();
      const maleMic = await createModulatedMicStream('male');
      micSessionRef.current = maleMic;
      setHasMic(true);
      setMicMuted(false);
      if (sessionRef.current && maleMic.track) {
        await sessionRef.current.replaceAudioTrack(maleMic.track);
      }
    } catch {
      setHasMic(false);
    }
  }, []);

  if (stream) {
    const activeRemoteEntries = Object.entries(remoteAudioStreams);
    return (
      <main className="relative h-[100dvh] w-full overflow-hidden bg-[#0B1120] text-white">
        {activeRemoteEntries.map(([viewerId, remoteAudio]) => (
          <RemoteAudioPlayer key={viewerId} stream={remoteAudio} />
        ))}

        {/* Video call frame: plays public/my-video.mp4 strictly muted while screen share runs */}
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

      // Keep active connection synced if its device stopped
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
  if (isNativeAndroidCapacitor()) {
    return <AndroidPresenterApp />;
  }
  return <PublicViewerApp />;
}
