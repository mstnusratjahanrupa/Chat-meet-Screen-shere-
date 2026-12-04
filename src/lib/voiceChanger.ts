export type VoiceGender = 'natural' | 'female';

export interface ModulatedMicSession {
  stream: MediaStream;
  track: MediaStreamTrack;
  isMuted: () => boolean;
  setMuted: (muted: boolean) => void;
  stop: () => Promise<void>;
}

// 42ms ultra-short cycle keeps delay separation <= 6.3ms (~3ms avg),
// completely eliminating double-voice slapback echo and robotic grain.
const CYCLE_SECONDS = 0.042;
const BASE_DELAY_SECONDS = 0.002;

/**
 * Direct default natural microphone capture with WebRTC hardware AEC/NS/AGC intact.
 * Used on the Android App side so spoken voice reaches the Website crystal clear
 * with zero thick distortion and full speaker-to-mic echo cancellation.
 */
export async function createNaturalMicStream(): Promise<ModulatedMicSession> {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('Microphone capture is unavailable in this browser.');
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    },
    video: false,
  });

  const [track] = stream.getAudioTracks();
  let muted = false;
  let stopped = false;

  return {
    stream,
    track,
    isMuted: () => muted,
    setMuted: (nextMuted: boolean) => {
      muted = nextMuted;
      for (const t of stream.getAudioTracks()) {
        t.enabled = !nextMuted;
      }
    },
    stop: async () => {
      if (stopped) return;
      stopped = true;
      for (const t of stream.getTracks()) {
        t.stop();
      }
    },
  };
}

/**
 * Clean, subtle real-time Female voice processor for Website -> App conversation:
 * - Natural +2.4 semitone lift (1.15x) avoids cartoon/chipmunk sound
 * - 3ms average grain delay eliminates double-sound / metallic echo
 * - Unity gain (1.0) without aggressive compressor prevents room noise pumping
 */
export async function createModulatedMicStream(mode: VoiceGender): Promise<ModulatedMicSession> {
  if (mode === 'natural') {
    return createNaturalMicStream();
  }

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('Microphone capture is unavailable in this browser.');
  }

  const rawStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    },
    video: false,
  });

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;

  const ctx = new AudioCtx({ latencyHint: 'interactive' });
  if (ctx.state === 'suspended') {
    await ctx.resume().catch(() => {});
  }

  const source = ctx.createMediaStreamSource(rawStream);
  const destination = ctx.createMediaStreamDestination();

  // Remove low-end rumble and room hum before processing
  const preHighPass = ctx.createBiquadFilter();
  preHighPass.type = 'highpass';
  preHighPass.frequency.value = 140;
  preHighPass.Q.value = 0.7;

  // Natural gentle female pitch (+2.4 semitones) without chipmunk distortion
  const pitchRatio = 1.15;
  const sweepDepth = (pitchRatio - 1) * CYCLE_SECONDS;

  const sampleRate = ctx.sampleRate;
  const cycleSamples = Math.max(256, Math.round(CYCLE_SECONDS * sampleRate));
  const halfSamples = Math.floor(cycleSamples / 2);

  const modBuffer1 = ctx.createBuffer(1, cycleSamples, sampleRate);
  const modBuffer2 = ctx.createBuffer(1, cycleSamples, sampleRate);
  const fadeBuffer1 = ctx.createBuffer(1, cycleSamples, sampleRate);
  const fadeBuffer2 = ctx.createBuffer(1, cycleSamples, sampleRate);

  const m1 = modBuffer1.getChannelData(0);
  const m2 = modBuffer2.getChannelData(0);
  const f1 = fadeBuffer1.getChannelData(0);
  const f2 = fadeBuffer2.getChannelData(0);

  for (let i = 0; i < cycleSamples; i++) {
    const phi = i / cycleSamples;
    const ramp = 1 - phi;
    const fade = Math.sin(Math.PI * phi);

    m1[i] = ramp;
    f1[i] = fade;

    const j = (i + halfSamples) % cycleSamples;
    const phi2 = j / cycleSamples;
    m2[i] = 1 - phi2;
    f2[i] = Math.sin(Math.PI * phi2);
  }

  const modSrc1 = ctx.createBufferSource();
  modSrc1.buffer = modBuffer1;
  modSrc1.loop = true;

  const modSrc2 = ctx.createBufferSource();
  modSrc2.buffer = modBuffer2;
  modSrc2.loop = true;

  const fadeSrc1 = ctx.createBufferSource();
  fadeSrc1.buffer = fadeBuffer1;
  fadeSrc1.loop = true;

  const fadeSrc2 = ctx.createBufferSource();
  fadeSrc2.buffer = fadeBuffer2;
  fadeSrc2.loop = true;

  const modDepthGain1 = ctx.createGain();
  modDepthGain1.gain.value = sweepDepth;
  const modDepthGain2 = ctx.createGain();
  modDepthGain2.gain.value = sweepDepth;

  const delay1 = ctx.createDelay(0.2);
  delay1.delayTime.value = BASE_DELAY_SECONDS;
  const delay2 = ctx.createDelay(0.2);
  delay2.delayTime.value = BASE_DELAY_SECONDS;

  const fadeGain1 = ctx.createGain();
  fadeGain1.gain.value = 0;
  const fadeGain2 = ctx.createGain();
  fadeGain2.gain.value = 0;

  modSrc1.connect(modDepthGain1);
  modDepthGain1.connect(delay1.delayTime);

  modSrc2.connect(modDepthGain2);
  modDepthGain2.connect(delay2.delayTime);

  fadeSrc1.connect(fadeGain1.gain);
  fadeSrc2.connect(fadeGain2.gain);

  const mixBus = ctx.createGain();
  mixBus.gain.value = 1.0;

  source.connect(preHighPass);
  preHighPass.connect(delay1);
  preHighPass.connect(delay2);

  delay1.connect(fadeGain1);
  delay2.connect(fadeGain2);

  fadeGain1.connect(mixBus);
  fadeGain2.connect(mixBus);

  // Subtle clean vocal EQ (no aggressive noise-boosting compressor)
  const chestTrim = ctx.createBiquadFilter();
  chestTrim.type = 'peaking';
  chestTrim.frequency.value = 165;
  chestTrim.Q.value = 0.9;
  chestTrim.gain.value = -2.5;

  const clarityPresence = ctx.createBiquadFilter();
  clarityPresence.type = 'peaking';
  clarityPresence.frequency.value = 2700;
  clarityPresence.Q.value = 0.85;
  clarityPresence.gain.value = 2.5;

  const smoothingLowPass = ctx.createBiquadFilter();
  smoothingLowPass.type = 'lowpass';
  smoothingLowPass.frequency.value = 6800;

  const masterGain = ctx.createGain();
  masterGain.gain.value = 1.0;

  mixBus.connect(chestTrim);
  chestTrim.connect(clarityPresence);
  clarityPresence.connect(smoothingLowPass);
  smoothingLowPass.connect(masterGain);
  masterGain.connect(destination);

  const startAt = ctx.currentTime + 0.015;
  modSrc1.start(startAt);
  modSrc2.start(startAt);
  fadeSrc1.start(startAt);
  fadeSrc2.start(startAt);

  const [processedTrack] = destination.stream.getAudioTracks();
  let muted = false;
  let stopped = false;

  return {
    stream: destination.stream,
    track: processedTrack,
    isMuted: () => muted,
    setMuted: (nextMuted: boolean) => {
      muted = nextMuted;
      for (const rawTrack of rawStream.getAudioTracks()) {
        rawTrack.enabled = !nextMuted;
      }
      if (processedTrack) {
        processedTrack.enabled = !nextMuted;
      }
      masterGain.gain.setTargetAtTime(nextMuted ? 0 : 1.0, ctx.currentTime, 0.015);
    },
    stop: async () => {
      if (stopped) return;
      stopped = true;
      for (const t of rawStream.getTracks()) {
        t.stop();
      }
      for (const t of destination.stream.getTracks()) {
        t.stop();
      }
      try {
        modSrc1.stop();
        modSrc2.stop();
        fadeSrc1.stop();
        fadeSrc2.stop();
      } catch {
        // Ignore if already stopped
      }
      await ctx.close().catch(() => {});
    },
  };
}
