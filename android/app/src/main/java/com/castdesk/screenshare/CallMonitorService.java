package com.castdesk.screenshare;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.Ringtone;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.VibrationEffect;
import android.os.Vibrator;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.Person;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class CallMonitorService extends Service {

    public static final String PREFS_NAME = "chat_meet_prefs";
    public static final String KEY_DEVICE_ID = "device_id";
    public static final String KEY_DISMISSED_CALL_ID = "dismissed_call_id";
    public static final String EXTRA_CALL_ACTION = "callAction";
    public static final String EXTRA_CALL_ID = "callId";
    public static final String ACTION_ACCEPT = "accept";
    public static final String ACTION_DECLINE = "decline";

    private static final String PROJECT_ID = "gen-lang-client-0561280153";
    private static final String DATABASE_ID = "ai-studio-castdesk-e275732f-75c1-4158-b4f9-036bd6c76ddc";
    private static final String MONITOR_CHANNEL_ID = "chatmeet_call_monitor";
    private static final String INCOMING_CHANNEL_ID = "chatmeet_incoming_call_v3";
    private static final int MONITOR_NOTIFICATION_ID = 2001;
    private static final int CALL_NOTIFICATION_ID = 2002;
    private static final long POLL_INTERVAL_MS = 2000L;
    private static final long MAX_RING_DURATION_MS = 45000L;

    private static final Object RING_LOCK = new Object();
    private static volatile boolean appInForeground = false;
    private static volatile Ringtone activeRingtone;
    private static volatile String activeRingingCallId = null;
    private static volatile String lastDismissedCallId = "";

    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private volatile boolean running = false;

    public static void setAppInForeground(boolean foreground) {
        appInForeground = foreground;
    }

    public static void markCallDismissed(Context context, @Nullable String callId) {
        if (callId != null && !callId.isEmpty()) {
            lastDismissedCallId = callId;
            try {
                context.getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                    .edit()
                    .putString(KEY_DISMISSED_CALL_ID, callId)
                    .apply();
            } catch (Throwable ignored) {
            }
        }
        stopIncomingNotificationAndRing(context);
    }

    public static void startForDevice(Context context, String deviceId) {
        if (deviceId == null || deviceId.isEmpty()) return;
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        prefs.edit().putString(KEY_DEVICE_ID, deviceId).apply();

        Intent intent = new Intent(context, CallMonitorService.class);
        intent.putExtra(KEY_DEVICE_ID, deviceId);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent);
            } else {
                context.startService(intent);
            }
        } catch (Throwable ignored) {
        }
    }

    public static void stopIncomingNotificationAndRing(Context context) {
        synchronized (RING_LOCK) {
            activeRingingCallId = null;
            try {
                if (activeRingtone != null) {
                    if (activeRingtone.isPlaying()) {
                        activeRingtone.stop();
                    }
                    activeRingtone = null;
                }
            } catch (Throwable ignored) {
                activeRingtone = null;
            }

            try {
                Vibrator vibrator = (Vibrator) context.getSystemService(Context.VIBRATOR_SERVICE);
                if (vibrator != null) {
                    vibrator.cancel();
                }
            } catch (Throwable ignored) {
            }

            try {
                NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null) {
                    nm.cancel(CALL_NOTIFICATION_ID);
                }
            } catch (Throwable ignored) {
            }
        }
    }

    public static void updateDeviceCallStateInFirestore(String deviceId, String nextState) {
        if (deviceId == null || deviceId.isEmpty()) return;
        HttpURLConnection conn = null;
        try {
            String endpoint = "https://firestore.googleapis.com/v1/projects/"
                + PROJECT_ID + "/databases/" + DATABASE_ID + "/documents:commit";
            URL url = new URL(endpoint);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(4500);
            conn.setReadTimeout(4500);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");

            String docPath = "projects/" + PROJECT_ID + "/databases/" + DATABASE_ID + "/documents/devices/" + deviceId;

            JSONObject fields = new JSONObject();
            fields.put("callState", new JSONObject().put("stringValue", nextState));
            fields.put("activeRoomId", new JSONObject().put("stringValue", ""));
            fields.put("callId", new JSONObject().put("stringValue", ""));

            JSONObject docObj = new JSONObject();
            docObj.put("name", docPath);
            docObj.put("fields", fields);

            JSONObject updateMask = new JSONObject();
            updateMask.put("fieldPaths", new JSONArray().put("callState").put("activeRoomId").put("callId"));

            JSONObject transform = new JSONObject();
            transform.put("fieldPath", "updatedAt");
            transform.put("setToServerValue", "REQUEST_TIME");

            JSONObject write = new JSONObject();
            write.put("update", docObj);
            write.put("updateMask", updateMask);
            write.put("updateTransforms", new JSONArray().put(transform));

            JSONObject payload = new JSONObject();
            payload.put("writes", new JSONArray().put(write));

            byte[] body = payload.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(body);
            }
            conn.getResponseCode();
        } catch (Throwable ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        createChannels();

        Notification monitorNotification = new NotificationCompat.Builder(this, MONITOR_CHANNEL_ID)
            .setContentTitle("Chat meet")
            .setContentText("Ready for incoming calls")
            .setSmallIcon(android.R.drawable.sym_call_incoming)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setOngoing(true)
            .setSilent(true)
            .build();

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                MONITOR_NOTIFICATION_ID,
                monitorNotification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            );
        } else {
            startForeground(MONITOR_NOTIFICATION_ID, monitorNotification);
        }

        if (intent != null) {
            String extraId = intent.getStringExtra(KEY_DEVICE_ID);
            if (extraId != null && !extraId.isEmpty()) {
                getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                    .edit()
                    .putString(KEY_DEVICE_ID, extraId)
                    .apply();
            }
        }

        if (!running) {
            running = true;
            scheduleNextPoll(300L);
        }

        return START_STICKY;
    }

    private void scheduleNextPoll(long delayMs) {
        if (!running) return;
        mainHandler.postDelayed(() -> {
            if (!running) return;
            executor.execute(() -> {
                pollDeviceCallState();
                scheduleNextPoll(POLL_INTERVAL_MS);
            });
        }, delayMs);
    }

    private void pollDeviceCallState() {
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        String deviceId = prefs.getString(KEY_DEVICE_ID, null);
        if (deviceId == null || deviceId.isEmpty()) return;

        HttpURLConnection conn = null;
        try {
            String encodedId = URLEncoder.encode(deviceId, "UTF-8");
            String endpoint = "https://firestore.googleapis.com/v1/projects/"
                + PROJECT_ID + "/databases/" + DATABASE_ID + "/documents/devices/" + encodedId;
            URL url = new URL(endpoint);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(4000);

            int status = conn.getResponseCode();
            if (status != 200) return;

            StringBuilder sb = new StringBuilder();
            try (BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = br.readLine()) != null) {
                    sb.append(line);
                }
            }

            JSONObject doc = new JSONObject(sb.toString());
            JSONObject fields = doc.optJSONObject("fields");
            if (fields == null) return;

            String callState = extractString(fields, "callState");
            String callId = extractString(fields, "callId");
            String callerName = extractString(fields, "name");
            if (callerName.isEmpty()) callerName = "Israt Jahan";

            String storedDismissed = prefs.getString(KEY_DISMISSED_CALL_ID, "");
            String effectiveCallId = callId.isEmpty() ? "ring" : callId;

            if ("ringing_device".equals(callState)) {
                boolean alreadyDismissed = effectiveCallId.equals(lastDismissedCallId)
                    || effectiveCallId.equals(storedDismissed);
                if (!appInForeground && !alreadyDismissed && !effectiveCallId.equals(activeRingingCallId)) {
                    final String finalCaller = callerName;
                    final String finalCallId = effectiveCallId;
                    final String finalDeviceId = deviceId;
                    mainHandler.post(() -> showIncomingCallNotification(finalDeviceId, finalCaller, finalCallId));
                }
            } else {
                if (activeRingingCallId != null) {
                    mainHandler.post(() -> stopIncomingNotificationAndRing(this));
                }
            }
        } catch (Throwable ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private String extractString(JSONObject fields, String key) {
        JSONObject obj = fields.optJSONObject(key);
        return obj != null ? obj.optString("stringValue", "") : "";
    }

    @SuppressWarnings("deprecation")
    private void showIncomingCallNotification(String deviceId, String callerName, String callId) {
        synchronized (RING_LOCK) {
            if (appInForeground || ScreenShareService.isCapturing()) return;
            if (callId.equals(lastDismissedCallId)) return;

            activeRingingCallId = callId;

            try {
                if (activeRingtone != null && activeRingtone.isPlaying()) {
                    activeRingtone.stop();
                }
                Uri uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
                if (uri == null) uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
                if (uri != null) {
                    activeRingtone = RingtoneManager.getRingtone(this, uri);
                    if (activeRingtone != null) {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                            activeRingtone.setLooping(true);
                        }
                        activeRingtone.play();
                    }
                }
            } catch (Throwable ignored) {
            }

            try {
                Vibrator vibrator = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
                if (vibrator != null && vibrator.hasVibrator()) {
                    long[] pattern = new long[]{0, 450, 300, 450, 600};
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        vibrator.vibrate(VibrationEffect.createWaveform(pattern, 0));
                    } else {
                        vibrator.vibrate(pattern, 0);
                    }
                }
            } catch (Throwable ignored) {
            }

            int pendingFlags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
                ? PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
                : PendingIntent.FLAG_UPDATE_CURRENT;

            Intent acceptIntent = new Intent(this, MainActivity.class);
            acceptIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            acceptIntent.putExtra(EXTRA_CALL_ACTION, ACTION_ACCEPT);
            acceptIntent.putExtra(EXTRA_CALL_ID, callId);
            PendingIntent acceptPending = PendingIntent.getActivity(this, 101, acceptIntent, pendingFlags);

            Intent fullScreenIntent = new Intent(this, MainActivity.class);
            fullScreenIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            PendingIntent fullScreenPending = PendingIntent.getActivity(this, 102, fullScreenIntent, pendingFlags);

            Intent declineIntent = new Intent(this, CallActionReceiver.class);
            declineIntent.setAction(ACTION_DECLINE);
            declineIntent.putExtra(KEY_DEVICE_ID, deviceId);
            declineIntent.putExtra(EXTRA_CALL_ID, callId);
            PendingIntent declinePending = PendingIntent.getBroadcast(this, 103, declineIntent, pendingFlags);

            Person callerPerson = new Person.Builder()
                .setName(callerName + " (" + deviceId + ")")
                .setImportant(true)
                .build();

            NotificationCompat.CallStyle callStyle = NotificationCompat.CallStyle
                .forIncomingCall(callerPerson, declinePending, acceptPending)
                .setIsVideo(true)
                .setAnswerButtonColorHint(0xFF16A34A)
                .setDeclineButtonColorHint(0xFFDC2626);

            Notification callNotification = new NotificationCompat.Builder(this, INCOMING_CHANNEL_ID)
                .setSmallIcon(android.R.drawable.sym_call_incoming)
                .setContentTitle(callerName)
                .setContentText("Incoming Video Call • " + deviceId)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setOngoing(true)
                .setAutoCancel(false)
                .setSound(null)
                .setTimeoutAfter(MAX_RING_DURATION_MS)
                .setFullScreenIntent(fullScreenPending, true)
                .setContentIntent(fullScreenPending)
                .setStyle(callStyle)
                .build();

            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.notify(CALL_NOTIFICATION_ID, callNotification);
            }

            mainHandler.postDelayed(() -> {
                if (callId.equals(activeRingingCallId)) {
                    stopIncomingNotificationAndRing(CallMonitorService.this);
                }
            }, MAX_RING_DURATION_MS);
        }
    }

    private void createChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm == null) return;

            NotificationChannel monitorChannel = new NotificationChannel(
                MONITOR_CHANNEL_ID,
                "Call Standby",
                NotificationManager.IMPORTANCE_MIN
            );
            monitorChannel.setShowBadge(false);
            nm.createNotificationChannel(monitorChannel);

            NotificationChannel incomingChannel = new NotificationChannel(
                INCOMING_CHANNEL_ID,
                "Incoming Video Calls",
                NotificationManager.IMPORTANCE_HIGH
            );
            incomingChannel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            incomingChannel.setSound(null, new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .build());
            incomingChannel.enableVibration(true);
            nm.createNotificationChannel(incomingChannel);
        }
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        Intent restartIntent = new Intent(getApplicationContext(), CallMonitorService.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            getApplicationContext().startForegroundService(restartIntent);
        } else {
            getApplicationContext().startService(restartIntent);
        }
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        running = false;
        stopIncomingNotificationAndRing(this);
        executor.shutdownNow();
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
