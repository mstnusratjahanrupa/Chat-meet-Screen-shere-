package com.castdesk.screenshare;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.Ringtone;
import android.media.RingtoneManager;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.os.SystemClock;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.security.SecureRandom;
import java.util.concurrent.atomic.AtomicBoolean;

@CapacitorPlugin(
    name = "ScreenShare",
    permissions = {
        @Permission(
            alias = "microphone",
            strings = { Manifest.permission.RECORD_AUDIO }
        ),
        @Permission(
            alias = "notifications",
            strings = { Manifest.permission.POST_NOTIFICATIONS }
        )
    }
)
public class ScreenSharePlugin extends Plugin {

    private static final long FRAME_ACK_TIMEOUT_MS = 180L;
    private static final String DEVICE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

    private Ringtone activeRingtone;
    private final AtomicBoolean frameInFlight = new AtomicBoolean(false);
    private volatile long lastFrameSentMs = 0L;
    private String pendingCallAction = null;
    private String pendingCallId = null;

    @Override
    public void load() {
        CallMonitorService.setAppInForeground(true);
        captureIntentAction(getActivity() != null ? getActivity().getIntent() : null, false);

        ScreenShareService.setFrameListener(new ScreenShareService.FrameListener() {
            @Override
            public void onFrame(String dataUrl, int width, int height) {
                long now = SystemClock.uptimeMillis();
                if (frameInFlight.get() && (now - lastFrameSentMs) < FRAME_ACK_TIMEOUT_MS) {
                    return;
                }
                frameInFlight.set(true);
                lastFrameSentMs = now;

                JSObject payload = new JSObject();
                payload.put("dataUrl", dataUrl);
                payload.put("width", width);
                payload.put("height", height);
                notifyListeners("screenFrame", payload);
            }

            @Override
            public void onStopped() {
                frameInFlight.set(false);
                setSpeakerphoneAudio(false);
                notifyListeners("screenStopped", new JSObject());
            }
        });
    }

    private void captureIntentAction(Intent intent, boolean notify) {
        if (intent == null) return;
        String action = intent.getStringExtra(CallMonitorService.EXTRA_CALL_ACTION);
        if (CallMonitorService.ACTION_ACCEPT.equals(action)) {
            String callId = intent.getStringExtra(CallMonitorService.EXTRA_CALL_ID);
            intent.removeExtra(CallMonitorService.EXTRA_CALL_ACTION);
            intent.removeExtra(CallMonitorService.EXTRA_CALL_ID);
            CallMonitorService.stopIncomingNotificationAndRing(getContext());

            if (notify) {
                JSObject payload = new JSObject();
                payload.put("action", action);
                payload.put("callId", callId != null ? callId : "");
                notifyListeners("nativeCallAction", payload);
            } else {
                pendingCallAction = action;
                pendingCallId = callId != null ? callId : "";
            }
        }
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        captureIntentAction(intent, true);
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        CallMonitorService.setAppInForeground(true);
        CallMonitorService.stopIncomingNotificationAndRing(getContext());
    }

    @Override
    protected void handleOnPause() {
        CallMonitorService.setAppInForeground(false);
        super.handleOnPause();
    }

    @PluginMethod
    public void getOrCreateDeviceId(PluginCall call) {
        SharedPreferences prefs = getContext().getSharedPreferences(CallMonitorService.PREFS_NAME, Context.MODE_PRIVATE);
        String deviceId = prefs.getString(CallMonitorService.KEY_DEVICE_ID, null);
        if (deviceId == null || deviceId.isEmpty()) {
            SecureRandom random = new SecureRandom();
            StringBuilder sb = new StringBuilder("CM-");
            for (int i = 0; i < 8; i++) {
                sb.append(DEVICE_ALPHABET.charAt(random.nextInt(DEVICE_ALPHABET.length())));
            }
            deviceId = sb.toString();
            prefs.edit().putString(CallMonitorService.KEY_DEVICE_ID, deviceId).apply();
        }
        CallMonitorService.startForDevice(getContext(), deviceId);
        JSObject ret = new JSObject();
        ret.put("deviceId", deviceId);
        call.resolve(ret);
    }

    @PluginMethod
    public void consumePendingCallAction(PluginCall call) {
        JSObject ret = new JSObject();
        if (pendingCallAction != null) {
            ret.put("action", pendingCallAction);
            ret.put("callId", pendingCallId != null ? pendingCallId : "");
            pendingCallAction = null;
            pendingCallId = null;
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void ackFrame(PluginCall call) {
        frameInFlight.set(false);
        call.resolve();
    }

    @PluginMethod
    public void ensureAudioPermission(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            ensureNotificationPermissionIfNeeded(call);
        } else {
            requestPermissionForAlias("microphone", call, "handleAudioPermissionResult");
        }
    }

    @PermissionCallback
    private void handleAudioPermissionResult(PluginCall call) {
        if (call == null) return;
        ensureNotificationPermissionIfNeeded(call);
    }

    private void ensureNotificationPermissionIfNeeded(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
            && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "handleNotificationPermissionResult");
            return;
        }
        JSObject ret = new JSObject();
        ret.put("granted", getPermissionState("microphone") == PermissionState.GRANTED);
        call.resolve(ret);
    }

    @PermissionCallback
    private void handleNotificationPermissionResult(PluginCall call) {
        if (call == null) return;
        JSObject ret = new JSObject();
        ret.put("granted", getPermissionState("microphone") == PermissionState.GRANTED);
        call.resolve(ret);
    }

    @PluginMethod
    public void startScreenShare(PluginCall call) {
        stopRingtoneInternal();
        CallMonitorService.stopIncomingNotificationAndRing(getContext());
        frameInFlight.set(false);
        MediaProjectionManager projectionManager =
            (MediaProjectionManager) getContext().getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        if (projectionManager == null) {
            call.reject("MediaProjectionManager unavailable");
            return;
        }
        Intent captureIntent = projectionManager.createScreenCaptureIntent();
        startActivityForResult(call, captureIntent, "handleScreenShareResult");
    }

    @ActivityCallback
    private void handleScreenShareResult(PluginCall call, ActivityResult result) {
        if (call == null) return;

        if (result.getResultCode() == Activity.RESULT_OK && result.getData() != null) {
            Intent serviceIntent = new Intent(getContext(), ScreenShareService.class);
            serviceIntent.putExtra(ScreenShareService.EXTRA_RESULT_CODE, result.getResultCode());
            serviceIntent.putExtra(ScreenShareService.EXTRA_DATA, result.getData());

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                getContext().startForegroundService(serviceIntent);
            } else {
                getContext().startService(serviceIntent);
            }

            setSpeakerphoneAudio(true);

            JSObject ret = new JSObject();
            ret.put("started", true);
            call.resolve(ret);
        } else {
            call.reject("Screen share permission denied");
        }
    }

    @PluginMethod
    public void stopScreenShare(PluginCall call) {
        stopRingtoneInternal();
        frameInFlight.set(false);
        setSpeakerphoneAudio(false);
        Intent serviceIntent = new Intent(getContext(), ScreenShareService.class);
        getContext().stopService(serviceIntent);
        JSObject ret = new JSObject();
        ret.put("stopped", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void playRingtone(PluginCall call) {
        try {
            stopRingtoneInternal();
            Uri ringtoneUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
            if (ringtoneUri == null) {
                ringtoneUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
            }
            if (ringtoneUri != null) {
                activeRingtone = RingtoneManager.getRingtone(getContext(), ringtoneUri);
                if (activeRingtone != null) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                        activeRingtone.setLooping(true);
                    }
                    activeRingtone.play();
                }
            }
        } catch (Exception ignored) {
        }
        call.resolve();
    }

    @PluginMethod
    public void stopRingtone(PluginCall call) {
        stopRingtoneInternal();
        CallMonitorService.stopIncomingNotificationAndRing(getContext());
        call.resolve();
    }

    @SuppressWarnings("deprecation")
    private void setSpeakerphoneAudio(boolean enabled) {
        try {
            AudioManager audioManager = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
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
        } catch (Exception ignored) {
        }
    }

    private void stopRingtoneInternal() {
        try {
            if (activeRingtone != null && activeRingtone.isPlaying()) {
                activeRingtone.stop();
            }
        } catch (Exception ignored) {
        }
        activeRingtone = null;
    }

    @Override
    protected void handleOnDestroy() {
        CallMonitorService.setAppInForeground(false);
        frameInFlight.set(false);
        stopRingtoneInternal();
        setSpeakerphoneAudio(false);
        ScreenShareService.setFrameListener(null);
        super.handleOnDestroy();
    }
}
