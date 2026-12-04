package com.castdesk.screenshare;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;

public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) return;
        SharedPreferences prefs = context.getSharedPreferences(CallMonitorService.PREFS_NAME, Context.MODE_PRIVATE);
        String deviceId = prefs.getString(CallMonitorService.KEY_DEVICE_ID, null);
        if (deviceId != null && !deviceId.isEmpty()) {
            CallMonitorService.startForDevice(context, deviceId);
        }
    }
}
