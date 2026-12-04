export type VoiceGender = 'male' | 'female';

export interface ModulatedMicSession {
  stream: MediaStream;
  track: MediaStreamTrack;
  isMuted: () => boolean;
  setMuted: (muted: boolean) => void;
  stop: () => Promise<void>;
}

const CYCLE_SECONDS = 0.085;
const BASE_DELAY_SECONDS = 0.005;

/**
 * Dual-delay-line overlap-add pitch shifter (Jungle algorithm) + vocal formant EQ.
 * Runs entirely on Web Audio native C++ audio nodes for ultra-low (~15ms) latency and compatibility
 * across Android WebView, Chrome, Safari, and Firefox.
 *
 * - 'male'   (App -> Website): shifts pitch down (~0.72x, -5.7 semitones) + warm chest resonance
 * - 'female' (Website -> App): shifts pitch up (~1.36x, +5.3 semitones) + bright vocal clarity
 */
export async function createModulatedMicStream(mode: VoiceGender): Promise<ModulatedMicSession> {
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

  // Pre-filter removes low-frequency handling thumps before pitch shifting
  const preHighPass = ctx.createBiquadFilter();
  preHighPass.type = 'highpass';
  preHighPass.frequency.value = mode === 'female' ? 120 : 70;
  preHighPass.Q.value = 0.7;

  // Compute exact delay sweep depth W = |1 - R| * T
  const isDownShift = mode === 'male';
  const pitchRatio = isDownShift ? 0.72 : 1.36;
  const sweepDepth = Math.abs(1 - pitchRatio) * CYCLE_SECONDS;

  const sampleRate = ctx.sampleRate;
  const cycleSamples = Math.max(256, Math.round(CYCLE_SECONDS * sampleRate));
  const halfSamples = Math.floor(cycleSamples / 2);

  // Create phase-locked ramp & raised-sine crossfade buffers (180 deg offset)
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
    const ramp = isDownShift ? phi : 1 - phi;
    const fade = Math.sin(Math.PI * phi);

    m1[i] = ramp;
    f1[i] = fade;

    const j = (i + halfSamples) % cycleSamples;
    const phi2 = j / cycleSamples;
    m2[i] = isDownShift ? phi2 : 1 - phi2;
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

  const delay1 = ctx.createDelay(0.5);
  delay1.delayTime.value = BASE_DELAY_SECONDS;
  const delay2 = ctx.createDelay(0.5);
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

  // Gender-specific formant EQ shaping
  const formantFilter1 = ctx.createBiquadFilter();
  const formantFilter2 = ctx.createBiquadFilter();
  const smoothingLowPass = ctx.createBiquadFilter();

  if (mode === 'female') {
    formantFilter1.type = 'peaking';
    formantFilter1.frequency.value = 2400;
    formantFilter1.Q.value = 0.9;
    formantFilter1.gain.value = 4.0;

    formantFilter2.type = 'peaking';
    formantFilter2.frequency.value = 210;
    formantFilter2.Q.value = 1.0;
    formantFilter2.gain.value = -3.0;

    smoothingLowPass.type = 'lowpass';
    smoothingLowPass.frequency.value = 7600;
  } else {
    formantFilter1.type = 'peaking';
    formantFilter1.frequency.value = 155;
    formantFilter1.Q.value = 0.9;
    formantFilter1.gain.value = 4.5;

    formantFilter2.type = 'highshelf';
    formantFilter2.frequency.value = 3200;
    formantFilter2.gain.value = -2.5;

    smoothingLowPass.type = 'lowpass';
    smoothingLowPass.frequency.value = 6800;
  }

  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = -20;
  compressor.knee.value = 12;
  compressor.ratio.value = 4;
  compressor.attack.value = 0.005;
  compressor.release.value = 0.15;

  const masterGain = ctx.createGain();
  masterGain.gain.value = 1.35;

  mixBus.connect(formantFilter1);
  formantFilter1.connect(formantFilter2);
  formantFilter2.connect(smoothingLowPass);
  smoothingLowPass.connect(compressor);
  compressor.connect(masterGain);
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
      masterGain.gain.setTargetAtTime(nextMuted ? 0 : 1.35, ctx.currentTime, 0.015);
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
