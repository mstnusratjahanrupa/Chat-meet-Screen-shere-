package com.castdesk.screenshare;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.SystemClock;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.view.WindowManager;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;

public class ScreenShareService extends Service {

    public interface FrameListener {
        void onFrame(String dataUrl, int width, int height);
        void onStopped();
    }

    public static final String EXTRA_RESULT_CODE = "resultCode";
    public static final String EXTRA_DATA = "data";
    private static final String CHANNEL_ID = "castdesk_screen_share";
    private static final int NOTIFICATION_ID = 1001;
    private static final long MIN_FRAME_INTERVAL_MS = 40L;
    private static final int MAX_CAPTURE_WIDTH = 720;
    private static final int JPEG_QUALITY = 75;

    private static volatile FrameListener frameListener;

    private final Object captureLock = new Object();
    private volatile boolean capturing = false;

    private MediaProjection mediaProjection;
    private VirtualDisplay virtualDisplay;
    private ImageReader imageReader;
    private HandlerThread handlerThread;
    private Handler backgroundHandler;
    private long lastFrameTimeMs = 0L;

    // Reusable buffers prevent per-frame heap allocations, GC stutter, and OOM crashes
    private Bitmap reusablePaddedBitmap;
    private Bitmap reusableOutputBitmap;
    private Canvas reusableCropCanvas;
    private int cachedPaddedWidth = -1;
    private int cachedOutputWidth = -1;
    private int cachedOutputHeight = -1;
    private final ByteArrayOutputStream jpegStream = new ByteArrayOutputStream(65536);

    public static void setFrameListener(@Nullable FrameListener listener) {
        frameListener = listener;
    }

    @SuppressWarnings("deprecation")
    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) {
            stopSelf();
            return START_NOT_STICKY;
        }

        createNotificationChannel();
        Notification notification = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Chat meet")
            .setContentText("Screen sharing is active")
            .setSmallIcon(android.R.drawable.presence_video_online)
            .setOngoing(true)
            .build();

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            );
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }

        int resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED);
        Intent resultData = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
            ? intent.getParcelableExtra(EXTRA_DATA, Intent.class)
            : intent.getParcelableExtra(EXTRA_DATA);

        if (resultCode != Activity.RESULT_OK || resultData == null) {
            stopSelf();
            return START_NOT_STICKY;
        }

        startCapture(resultCode, resultData);
        return START_NOT_STICKY;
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
            lastFrameTimeMs = 0L;

            mediaProjection.registerCallback(new MediaProjection.Callback() {
                @Override
                public void onStop() {
                    capturing = false;
                    FrameListener listener = frameListener;
                    if (listener != null) {
                        listener.onStopped();
                    }
                    stopSelf();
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
                        // Never crash foreground service on transient frame/memory error
                    }
                }

                if (dataUrl != null) {
                    FrameListener listener = frameListener;
                    if (listener != null) {
                        listener.onFrame(dataUrl, width, height);
                    }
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
    }

    private void recycleBitmap(@Nullable Bitmap bitmap) {
        if (bitmap != null && !bitmap.isRecycled()) {
            bitmap.recycle();
        }
    }

    private void stopCaptureResourcesLocked() {
        capturing = false;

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
    public void onDestroy() {
        synchronized (captureLock) {
            stopCaptureResourcesLocked();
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
