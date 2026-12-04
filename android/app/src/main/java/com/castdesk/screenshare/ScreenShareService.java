package com.castdesk.screenshare;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.view.View;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import androidx.webkit.WebViewAssetLoader;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.util.Locale;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

public class ScreenShareService extends Service {

    public interface ServiceListener {
        void onStateChanged(boolean capturing, String callPhase, boolean micMuted, String roomCode);
        void onStopped();
    }

    public static final String ACTION_START_CAPTURE = "com.castdesk.screenshare.ACTION_START_CAPTURE";
    public static final String ACTION_STOP_SHARE = "com.castdesk.screenshare.ACTION_STOP_SHARE";
    public static final String ACTION_SET_MIC_MUTED = "com.castdesk.screenshare.ACTION_SET_MIC_MUTED";

    public static final String EXTRA_RESULT_CODE = "resultCode";
    public static final String EXTRA_DATA = "data";
    public static final String EXTRA_DEVICE_ID = "deviceId";
    public static final String EXTRA_CALL_MODE = "callMode";
    public static final String EXTRA_CALL_ID = "callId";
    public static final String EXTRA_MIC_MUTED = "micMuted";

    private static final String CHANNEL_ID = "castdesk_screen_share";
    private static final int NOTIFICATION_ID = 1001;
    private static final long MIN_FRAME_INTERVAL_MS = 40L;
    private static final long FRAME_ACK_TIMEOUT_MS = 180L;
    private static final int MAX_CAPTURE_WIDTH = 720;
    private static final int JPEG_QUALITY = 75;
    private static final String ASSET_HOST = "appassets.androidplatform.net";

    private static volatile ServiceListener serviceListener;
    private static volatile boolean instanceCapturing = false;
    private static volatile String activeCallPhase = "calling_web";
    private static volatile boolean micMutedState = false;
    private static volatile String activeRoomCode = "";
    private static volatile String activeDeviceId = "";
    private static volatile String activeCallId = "";

    private final Object captureLock = new Object();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AtomicReference<String> pendingFramePacket = new AtomicReference<>(null);
    private final AtomicBoolean frameInFlight = new AtomicBoolean(false);
    private volatile long lastFrameDispatchedMs = 0L;
    private volatile boolean capturing = false;
    private volatile boolean explicitStopHandled = false;

    private MediaProjection mediaProjection;
    private VirtualDisplay virtualDisplay;
    private ImageReader imageReader;
    private HandlerThread handlerThread;
    private Handler backgroundHandler;
    private long lastFrameTimeMs = 0L;
    private PowerManager.WakeLock wakeLock;
    private WebView headlessWebView;
    private WebViewAssetLoader assetLoader;

    // Reusable buffers prevent per-frame heap allocations, GC stutter, and OOM crashes
    private Bitmap reusablePaddedBitmap;
    private Bitmap reusableOutputBitmap;
    private Canvas reusableCropCanvas;
    private int cachedPaddedWidth = -1;
    private int cachedOutputWidth = -1;
    private int cachedOutputHeight = -1;
    private final ByteArrayOutputStream jpegStream = new ByteArrayOutputStream(65536);

    public static void setServiceListener(@Nullable ServiceListener listener) {
        serviceListener = listener;
    }

    public static boolean isCapturing() {
        return instanceCapturing;
    }

    public static String getActiveCallPhase() {
        return activeCallPhase;
    }

    public static boolean isMicMutedState() {
        return micMutedState;
    }

    public static String getActiveRoomCode() {
        return activeRoomCode;
    }

    public static void stopExplicitly(Context context) {
        instanceCapturing = false;
        activeRoomCode = "";
        activeCallPhase = "calling_web";
        micMutedState = false;
        Intent stopIntent = new Intent(context, ScreenShareService.class);
        context.stopService(stopIntent);
    }

    @SuppressWarnings("deprecation")
    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) {
            stopSelf();
            return START_NOT_STICKY;
        }

        String action = intent.getAction();
        if (ACTION_STOP_SHARE.equals(action)) {
            cleanupAndStopSelf(true);
            return START_NOT_STICKY;
        }

        if (ACTION_SET_MIC_MUTED.equals(action)) {
            boolean muted = intent.getBooleanExtra(EXTRA_MIC_MUTED, false);
            micMutedState = muted;
            mainHandler.post(() -> {
                if (headlessWebView != null) {
                    headlessWebView.evaluateJavascript(
                        "window.__setNativeMicMuted && window.__setNativeMicMuted(" + (muted ? "true" : "false") + ")",
                        null
                    );
                }
            });
            notifyListenerState();
            return START_STICKY;
        }

        int resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED);
        Intent resultData = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
            ? intent.getParcelableExtra(EXTRA_DATA, Intent.class)
            : intent.getParcelableExtra(EXTRA_DATA);

        if (resultCode != Activity.RESULT_OK || resultData == null) {
            stopSelf();
            return START_NOT_STICKY;
        }

        String passedDeviceId = intent.getStringExtra(EXTRA_DEVICE_ID);
        if (passedDeviceId == null || passedDeviceId.isEmpty()) {
            SharedPreferences prefs = getSharedPreferences(CallMonitorService.PREFS_NAME, MODE_PRIVATE);
            passedDeviceId = prefs.getString(CallMonitorService.KEY_DEVICE_ID, "");
        }
        String passedMode = intent.getStringExtra(EXTRA_CALL_MODE);
        String passedCallId = intent.getStringExtra(EXTRA_CALL_ID);

        activeDeviceId = passedDeviceId != null ? passedDeviceId : "";
        activeCallPhase = "live".equals(passedMode) ? "live" : "calling_web";
        activeCallId = passedCallId != null ? passedCallId : "";
        activeRoomCode = "";
        micMutedState = false;
        explicitStopHandled = false;

        createNotificationChannel();
        Notification notification = buildOngoingNotification(activeDeviceId);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            int fgType = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION;
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
                == PackageManager.PERMISSION_GRANTED) {
                fgType |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
            }
            startForeground(NOTIFICATION_ID, notification, fgType);
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            );
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }

        acquireWakeLock();
        setSpeakerphoneAudio(true);
        startCapture(resultCode, resultData);
        mainHandler.post(() -> startHeadlessBroadcasterWebView(activeDeviceId, activeCallPhase, activeCallId));

        return START_STICKY;
    }

    private Notification buildOngoingNotification(String deviceId) {
        int pendingFlags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
            ? PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
            : PendingIntent.FLAG_UPDATE_CURRENT;

        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPending = PendingIntent.getActivity(this, 301, openIntent, pendingFlags);

        Intent stopIntent = new Intent(this, CallActionReceiver.class);
        stopIntent.setAction(ACTION_STOP_SHARE);
        stopIntent.putExtra(CallMonitorService.KEY_DEVICE_ID, deviceId);
        PendingIntent stopPending = PendingIntent.getBroadcast(this, 302, stopIntent, pendingFlags);

        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Chat meet")
            .setContentText("Screen sharing is active")
            .setSmallIcon(android.R.drawable.presence_video_online)
            .setOngoing(true)
            .setContentIntent(openPending)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Stop", stopPending)
            .build();
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void startHeadlessBroadcasterWebView(String deviceId, String mode, String callId) {
        destroyHeadlessWebViewOnMain();

        assetLoader = new WebViewAssetLoader.Builder()
            .setDomain(ASSET_HOST)
            .addPathHandler("/", path -> {
                String cleanPath = path == null ? "" : path;
                while (cleanPath.startsWith("/")) {
                    cleanPath = cleanPath.substring(1);
                }
                if (cleanPath.isEmpty()) {
                    cleanPath = "index.html";
                }
                try {
                    InputStream is = getAssets().open("public/" + cleanPath);
                    return new WebResourceResponse(guessMimeType(cleanPath), "UTF-8", is);
                } catch (IOException e) {
                    return null;
                }
            })
            .build();

        WebView webView = new WebView(getApplicationContext());
        webView.setLayerType(View.LAYER_TYPE_SOFTWARE, null);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        }

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setAllowFileAccess(false);

        webView.setWebViewClient(new WebViewClient() {
            @Nullable
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (assetLoader == null || request == null) return null;
                return assetLoader.shouldInterceptRequest(request.getUrl());
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                if (request == null) return;
                Uri origin = request.getOrigin();
                if (origin != null && ASSET_HOST.equalsIgnoreCase(origin.getHost())) {
                    request.grant(request.getResources());
                } else {
                    request.deny();
                }
            }
        });

        webView.addJavascriptInterface(new NativeBridge(), "AndroidNativeScreen");

        int wSpec = View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY);
        int hSpec = View.MeasureSpec.makeMeasureSpec(640, View.MeasureSpec.EXACTLY);
        webView.measure(wSpec, hSpec);
        webView.layout(0, 0, 360, 640);

        String url = "https://" + ASSET_HOST + "/index.html?headlessBroadcaster=1"
            + "&deviceId=" + Uri.encode(deviceId)
            + "&mode=" + Uri.encode(mode)
            + "&callId=" + Uri.encode(callId);

        headlessWebView = webView;
        webView.loadUrl(url);
        webView.onResume();
        webView.resumeTimers();
    }

    private void destroyHeadlessWebViewOnMain() {
        destroySpecificWebView(headlessWebView);
        headlessWebView = null;
    }

    private void destroySpecificWebView(@Nullable WebView wv) {
        if (wv != null) {
            try {
                wv.removeJavascriptInterface("AndroidNativeScreen");
                wv.stopLoading();
                wv.loadUrl("about:blank");
                wv.onPause();
                wv.destroy();
            } catch (Throwable ignored) {
            }
        }
    }

    private String guessMimeType(String path) {
        String lower = path.toLowerCase(Locale.US);
        if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
        if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript";
        if (lower.endsWith(".css")) return "text/css";
        if (lower.endsWith(".json") || lower.endsWith(".webmanifest")) return "application/json";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".mp4")) return "video/mp4";
        if (lower.endsWith(".woff")) return "font/woff";
        if (lower.endsWith(".woff2")) return "font/woff2";
        return "application/octet-stream";
    }

    private final class NativeBridge {
        @JavascriptInterface
        public String takePendingFramePacket() {
            String packet = pendingFramePacket.getAndSet(null);
            return packet != null ? packet : "";
        }

        @JavascriptInterface
        public void ackFrame() {
            frameInFlight.set(false);
            if (pendingFramePacket.get() != null) {
                dispatchFrameAvailable();
            }
        }

        @JavascriptInterface
        public boolean isMicMuted() {
            return micMutedState;
        }

        @JavascriptInterface
        public void onBroadcastReady(String roomCode) {
            activeRoomCode = roomCode != null ? roomCode : "";
            notifyListenerState();
        }

        @JavascriptInterface
        public void onCallPhaseUpdated(String phase) {
            activeCallPhase = "live".equals(phase) ? "live" : "calling_web";
            notifyListenerState();
        }

        @JavascriptInterface
        public void requestStopFromJs() {
            mainHandler.post(() -> cleanupAndStopSelf(false));
        }
    }

    private void dispatchFrameAvailable() {
        if (!capturing) return;
        long now = SystemClock.uptimeMillis();
        if (frameInFlight.get() && (now - lastFrameDispatchedMs) < FRAME_ACK_TIMEOUT_MS) {
            return;
        }
        frameInFlight.set(true);
        lastFrameDispatchedMs = now;
        mainHandler.post(() -> {
            if (!capturing || headlessWebView == null) {
                frameInFlight.set(false);
                return;
            }
            headlessWebView.evaluateJavascript(
                "window.__onNativeScreenFrame && window.__onNativeScreenFrame()",
                null
            );
        });
    }

    private void notifyListenerState() {
        final boolean isCap = instanceCapturing;
        final String phase = activeCallPhase;
        final boolean muted = micMutedState;
        final String room = activeRoomCode;
        mainHandler.post(() -> {
            ServiceListener listener = serviceListener;
            if (listener != null) {
                listener.onStateChanged(isCap, phase, muted, room);
            }
        });
    }

    @SuppressWarnings("deprecation")
    private void startCapture(int resultCode, Intent resultData) {
        synchronized (captureLock) {
            stopCaptureResourcesLocked();

            MediaProjectionManager projectionManager =
                (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
            if (projectionManager == null) {
                stopSelf();
                return;
            }

            mediaProjection = projectionManager.getMediaProjection(resultCode, resultData);
            if (mediaProjection == null) {
                stopSelf();
                return;
            }

            handlerThread = new HandlerThread("ChatMeetCaptureThread");
            handlerThread.start();
            backgroundHandler = new Handler(handlerThread.getLooper());
            capturing = true;
            instanceCapturing = true;
            lastFrameTimeMs = 0L;
            frameInFlight.set(false);
            pendingFramePacket.set(null);

            mediaProjection.registerCallback(new MediaProjection.Callback() {
                @Override
                public void onStop() {
                    cleanupAndStopSelf(true);
                }
            }, backgroundHandler);

            DisplayMetrics metrics = new DisplayMetrics();
            WindowManager wm = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
            if (wm != null) {
                wm.getDefaultDisplay().getRealMetrics(metrics);
            } else {
                metrics = getResources().getDisplayMetrics();
            }

            int srcWidth = Math.max(metrics.widthPixels, 360);
            int srcHeight = Math.max(metrics.heightPixels, 640);
            float scale = srcWidth > MAX_CAPTURE_WIDTH ? ((float) MAX_CAPTURE_WIDTH / srcWidth) : 1f;
            final int width = Math.max(2, Math.round(srcWidth * scale) & ~1);
            final int height = Math.max(2, Math.round(srcHeight * scale) & ~1);
            int dpi = Math.max(metrics.densityDpi, 160);

            imageReader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2);
            imageReader.setOnImageAvailableListener(reader -> {
                if (!capturing) return;

                long now = SystemClock.uptimeMillis();
                if (now - lastFrameTimeMs < MIN_FRAME_INTERVAL_MS) {
                    try (Image skipped = reader.acquireLatestImage()) {
                        // Drop frame smoothly to keep target framerate without queue buildup
                    } catch (Throwable ignored) {
                    }
                    return;
                }

                String dataUrl = null;
                synchronized (captureLock) {
                    if (!capturing || imageReader == null) return;

                    try (Image image = reader.acquireLatestImage()) {
                        if (image == null) return;
                        lastFrameTimeMs = now;

                        Image.Plane[] planes = image.getPlanes();
                        if (planes == null || planes.length == 0) return;

                        ByteBuffer buffer = planes[0].getBuffer();
                        int pixelStride = planes[0].getPixelStride();
                        int rowStride = planes[0].getRowStride();
                        if (buffer == null || pixelStride <= 0) return;

                        int rowPadding = Math.max(0, rowStride - pixelStride * width);
                        int paddedWidth = width + (rowPadding / pixelStride);
                        if (paddedWidth < width) paddedWidth = width;

                        if (reusableOutputBitmap == null
                            || cachedOutputWidth != width
                            || cachedOutputHeight != height) {
                            recycleBitmap(reusableOutputBitmap);
                            reusableOutputBitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
                            reusableCropCanvas = new Canvas(reusableOutputBitmap);
                            cachedOutputWidth = width;
                            cachedOutputHeight = height;
                        }

                        if (paddedWidth == width) {
                            reusableOutputBitmap.copyPixelsFromBuffer(buffer);
                        } else {
                            if (reusablePaddedBitmap == null
                                || cachedPaddedWidth != paddedWidth
                                || cachedOutputHeight != height) {
                                recycleBitmap(reusablePaddedBitmap);
                                reusablePaddedBitmap = Bitmap.createBitmap(paddedWidth, height, Bitmap.Config.ARGB_8888);
                                cachedPaddedWidth = paddedWidth;
                            }
                            reusablePaddedBitmap.copyPixelsFromBuffer(buffer);
                            Rect srcRect = new Rect(0, 0, width, height);
                            Rect dstRect = new Rect(0, 0, width, height);
                            reusableCropCanvas.drawBitmap(reusablePaddedBitmap, srcRect, dstRect, null);
                        }

                        jpegStream.reset();
                        reusableOutputBitmap.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, jpegStream);
                        String base64 = Base64.encodeToString(jpegStream.toByteArray(), Base64.NO_WRAP);
                        dataUrl = "data:image/jpeg;base64," + base64;
                    } catch (Throwable ignored) {
                    }
                }

                if (dataUrl != null) {
                    pendingFramePacket.set(width + "|" + height + "|" + dataUrl);
                    dispatchFrameAvailable();
                }
            }, backgroundHandler);

            virtualDisplay = mediaProjection.createVirtualDisplay(
                "ChatMeetCapture",
                width,
                height,
                dpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                imageReader.getSurface(),
                null,
                backgroundHandler
            );
        }

        notifyListenerState();
    }

    private void cleanupAndStopSelf(boolean updateFirestoreIdle) {
        if (explicitStopHandled) return;
        explicitStopHandled = true;

        capturing = false;
        instanceCapturing = false;
        activeRoomCode = "";
        activeCallPhase = "calling_web";
        micMutedState = false;

        final String stoppedDeviceId = activeDeviceId;
        if (updateFirestoreIdle && stoppedDeviceId != null && !stoppedDeviceId.isEmpty()) {
            Executors.newSingleThreadExecutor().execute(() ->
                CallMonitorService.updateDeviceCallStateInFirestore(stoppedDeviceId, "idle")
            );
        }

        mainHandler.post(() -> {
            ServiceListener listener = serviceListener;
            if (listener != null) {
                listener.onStopped();
            }
        });

        stopSelf();
    }

    private void acquireWakeLock() {
        try {
            if (wakeLock == null) {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm != null) {
                    wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ChatMeet:ScreenShareWakeLock");
                    wakeLock.setReferenceCounted(false);
                }
            }
            if (wakeLock != null && !wakeLock.isHeld()) {
                wakeLock.acquire(4 * 60 * 60 * 1000L);
            }
        } catch (Throwable ignored) {
        }
    }

    private void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) {
                wakeLock.release();
            }
        } catch (Throwable ignored) {
        }
    }

    @SuppressWarnings("deprecation")
    private void setSpeakerphoneAudio(boolean enabled) {
        try {
            AudioManager audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            if (audioManager == null) return;

            if (enabled) {
                audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    for (AudioDeviceInfo device : audioManager.getAvailableCommunicationDevices()) {
                        if (device.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) {
                            audioManager.setCommunicationDevice(device);
                            return;
                        }
                    }
                }
                audioManager.setSpeakerphoneOn(true);
            } else {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    audioManager.clearCommunicationDevice();
                } else {
                    audioManager.setSpeakerphoneOn(false);
                }
                audioManager.setMode(AudioManager.MODE_NORMAL);
            }
        } catch (Throwable ignored) {
        }
    }

    private void recycleBitmap(@Nullable Bitmap bitmap) {
        if (bitmap != null && !bitmap.isRecycled()) {
            bitmap.recycle();
        }
    }

    private void stopCaptureResourcesLocked() {
        capturing = false;
        instanceCapturing = false;
        frameInFlight.set(false);
        pendingFramePacket.set(null);

        if (virtualDisplay != null) {
            try {
                virtualDisplay.release();
            } catch (Throwable ignored) {
            }
            virtualDisplay = null;
        }
        if (imageReader != null) {
            try {
                imageReader.setOnImageAvailableListener(null, null);
                imageReader.close();
            } catch (Throwable ignored) {
            }
            imageReader = null;
        }
        if (mediaProjection != null) {
            try {
                mediaProjection.stop();
            } catch (Throwable ignored) {
            }
            mediaProjection = null;
        }
        if (handlerThread != null) {
            try {
                handlerThread.quitSafely();
            } catch (Throwable ignored) {
            }
            handlerThread = null;
        }
        backgroundHandler = null;

        reusableCropCanvas = null;
        recycleBitmap(reusablePaddedBitmap);
        reusablePaddedBitmap = null;
        recycleBitmap(reusableOutputBitmap);
        reusableOutputBitmap = null;
        cachedPaddedWidth = -1;
        cachedOutputWidth = -1;
        cachedOutputHeight = -1;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // Keep ForegroundService & headless WebRTC WebView running when user closes the app task
    }

    @Override
    public void onDestroy() {
        capturing = false;
        instanceCapturing = false;
        activeRoomCode = "";
        synchronized (captureLock) {
            stopCaptureResourcesLocked();
        }
        final WebView wvToDestroy = headlessWebView;
        headlessWebView = null;
        if (wvToDestroy != null) {
            if (Looper.myLooper() == Looper.getMainLooper()) {
                destroySpecificWebView(wvToDestroy);
            } else {
                mainHandler.post(() -> destroySpecificWebView(wvToDestroy));
            }
        }
        releaseWakeLock();
        setSpeakerphoneAudio(false);

        if (!explicitStopHandled) {
            mainHandler.post(() -> {
                ServiceListener listener = serviceListener;
                if (listener != null) {
                    listener.onStopped();
                }
            });
        }

        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Screen Sharing",
                NotificationManager.IMPORTANCE_LOW
            );
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) {
                manager.createNotificationChannel(channel);
            }
        }
    }
}
