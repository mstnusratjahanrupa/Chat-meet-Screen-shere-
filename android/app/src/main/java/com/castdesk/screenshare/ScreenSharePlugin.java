package com.castdesk.screenshare;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.media.Ringtone;
import android.media.RingtoneManager;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;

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
import java.util.concurrent.Executors;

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

    private static final String DEVICE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

    private Ringtone activeRingtone;
    private String pendingCallAction = null;
    private String pendingCallId = null;
    private String pendingStartMode = "calling_web";
    private String pendingStartCallId = "";

    @Override
    public void load() {
        CallMonitorService.setAppInForeground(true);
        captureIntentAction(getActivity() != null ? getActivity().getIntent() : null, false);

        ScreenShareService.setServiceListener(new ScreenShareService.ServiceListener() {
            @Override
            public void onStateChanged(boolean capturing, String callPhase, boolean micMuted, String roomCode) {
                emitSharingState(capturing, callPhase, micMuted, roomCode);
            }

            @Override
            public void onStopped() {
                notifyListeners("screenStopped", new JSObject());
            }
        });
    }

    private void emitSharingState(boolean capturing, String callPhase, boolean micMuted, String roomCode) {
        JSObject payload = new JSObject();
        payload.put("active", capturing);
        payload.put("callPhase", callPhase != null ? callPhase : "calling_web");
        payload.put("micMuted", micMuted);
        payload.put("roomCode", roomCode != null ? roomCode : "");
        notifyListeners("sharingStateChanged", payload);
    }

    private void captureIntentAction(Intent intent, boolean notify) {
        if (intent == null) return;
        String action = intent.getStringExtra(CallMonitorService.EXTRA_CALL_ACTION);
        if (CallMonitorService.ACTION_ACCEPT.equals(action)) {
            String callId = intent.getStringExtra(CallMonitorService.EXTRA_CALL_ID);
            intent.removeExtra(CallMonitorService.EXTRA_CALL_ACTION);
            intent.removeExtra(CallMonitorService.EXTRA_CALL_ID);
            CallMonitorService.markCallDismissed(getContext(), callId);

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
        emitSharingState(
            ScreenShareService.isCapturing(),
            ScreenShareService.getActiveCallPhase(),
            ScreenShareService.isMicMutedState(),
            ScreenShareService.getActiveRoomCode()
        );
    }

    @Override
    protected void handleOnPause() {
        if (!ScreenShareService.isCapturing()) {
            CallMonitorService.setAppInForeground(false);
        }
        super.handleOnPause();
    }

    private String ensureLocalDeviceId() {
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
        return deviceId;
    }

    @PluginMethod
    public void getOrCreateDeviceId(PluginCall call) {
        String deviceId = ensureLocalDeviceId();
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
    public void getSharingState(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("active", ScreenShareService.isCapturing());
        ret.put("callPhase", ScreenShareService.getActiveCallPhase());
        ret.put("micMuted", ScreenShareService.isMicMutedState());
        ret.put("roomCode", ScreenShareService.getActiveRoomCode());
        call.resolve(ret);
    }

    @PluginMethod
    public void setMicMuted(PluginCall call) {
        boolean muted = Boolean.TRUE.equals(call.getBoolean("muted", false));
        if (ScreenShareService.isCapturing()) {
            Intent intent = new Intent(getContext(), ScreenShareService.class);
            intent.setAction(ScreenShareService.ACTION_SET_MIC_MUTED);
            intent.putExtra(ScreenShareService.EXTRA_MIC_MUTED, muted);
            getContext().startService(intent);
        }
        JSObject ret = new JSObject();
        ret.put("micMuted", muted);
        call.resolve(ret);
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

        if (ScreenShareService.isCapturing()) {
            JSObject ret = new JSObject();
            ret.put("started", true);
            call.resolve(ret);
            return;
        }

        String requestedMode = call.getString("mode", "calling_web");
        pendingStartMode = "live".equals(requestedMode) ? "live" : "calling_web";
        String requestedCallId = call.getString("callId", "");
        pendingStartCallId = requestedCallId != null ? requestedCallId : "";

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
            String deviceId = ensureLocalDeviceId();
            Intent serviceIntent = new Intent(getContext(), ScreenShareService.class);
            serviceIntent.setAction(ScreenShareService.ACTION_START_CAPTURE);
            serviceIntent.putExtra(ScreenShareService.EXTRA_RESULT_CODE, result.getResultCode());
            serviceIntent.putExtra(ScreenShareService.EXTRA_DATA, result.getData());
            serviceIntent.putExtra(ScreenShareService.EXTRA_DEVICE_ID, deviceId);
            serviceIntent.putExtra(ScreenShareService.EXTRA_CALL_MODE, pendingStartMode);
            serviceIntent.putExtra(ScreenShareService.EXTRA_CALL_ID, pendingStartCallId);

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                getContext().startForegroundService(serviceIntent);
            } else {
                getContext().startService(serviceIntent);
            }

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
        ScreenShareService.stopExplicitly(getContext());
        String deviceId = ensureLocalDeviceId();
        Executors.newSingleThreadExecutor().execute(() ->
            CallMonitorService.updateDeviceCallStateInFirestore(deviceId, "idle")
        );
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
        String callId = call.getString("callId", null);
        stopRingtoneInternal();
        if (callId != null && !callId.isEmpty()) {
            CallMonitorService.markCallDismissed(getContext(), callId);
        } else {
            CallMonitorService.stopIncomingNotificationAndRing(getContext());
        }
        call.resolve();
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
        // Screen sharing runs inside ScreenShareService independently of MainActivity;
        // closing the app must NOT stop an active screen share.
        CallMonitorService.setAppInForeground(false);
        stopRingtoneInternal();
        ScreenShareService.setServiceListener(null);
        super.handleOnDestroy();
    }
}
