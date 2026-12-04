package com.castdesk.screenshare;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

import java.util.concurrent.Executors;

public class CallActionReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        if (CallMonitorService.ACTION_DECLINE.equals(intent.getAction())) {
            CallMonitorService.stopIncomingNotificationAndRing(context);
            final String deviceId = intent.getStringExtra(CallMonitorService.KEY_DEVICE_ID);
            final PendingResult pending = goAsync();
            Executors.newSingleThreadExecutor().execute(() -> {
                try {
                    CallMonitorService.declineCallInFirestore(deviceId);
                } finally {
                    pending.finish();
                }
            });
        }
    }
}
