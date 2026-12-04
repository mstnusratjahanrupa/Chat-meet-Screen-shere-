package com.castdesk.screenshare;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;

import java.util.concurrent.Executors;

public class CallActionReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();

        if (CallMonitorService.ACTION_DECLINE.equals(action)) {
            String callId = intent.getStringExtra(CallMonitorService.EXTRA_CALL_ID);
            CallMonitorService.markCallDismissed(context, callId);
            final String deviceId = resolveDeviceId(context, intent);
            final PendingResult pending = goAsync();
            Executors.newSingleThreadExecutor().execute(() -> {
                try {
                    CallMonitorService.updateDeviceCallStateInFirestore(deviceId, "declined");
                } finally {
                    pending.finish();
                }
            });
        } else if (ScreenShareService.ACTION_STOP_SHARE.equals(action)) {
            final String deviceId = resolveDeviceId(context, intent);
            ScreenShareService.stopExplicitly(context);
            final PendingResult pending = goAsync();
            Executors.newSingleThreadExecutor().execute(() -> {
                try {
                    CallMonitorService.updateDeviceCallStateInFirestore(deviceId, "idle");
                } finally {
                    pending.finish();
                }
            });
        }
    }

    private String resolveDeviceId(Context context, Intent intent) {
        String deviceId = intent.getStringExtra(CallMonitorService.KEY_DEVICE_ID);
        if (deviceId != null && !deviceId.isEmpty()) {
            return deviceId;
        }
        SharedPreferences prefs = context.getSharedPreferences(CallMonitorService.PREFS_NAME, Context.MODE_PRIVATE);
        return prefs.getString(CallMonitorService.KEY_DEVICE_ID, "");
    }
}
