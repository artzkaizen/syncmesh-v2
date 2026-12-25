package io.syncmesh.phone

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

private const val CHANNEL = "syncmesh"
private const val NOTIFICATION = 7_411
private const val TITLE = "title"
private const val TEXT = "text"

/**
 * Keeps the app's process while it is behind others, so that its Bluetooth links stay and it goes
 * on taking in what comes. Android wants a notification for that, and the owner can see by it that
 * the app is at work. It runs no code of its own and holds the processor awake for nothing: the
 * radio wakes the phone when something arrives.
 */
class SyncService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val shown = notification(intent?.getStringExtra(TITLE), intent?.getStringExtra(TEXT))
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q)
      startForeground(NOTIFICATION, shown, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE)
    else startForeground(NOTIFICATION, shown)
    // one the system ends is not begun again without the app: it would hold a process with no links
    return START_NOT_STICKY
  }

  private fun notification(title: String?, text: String?): Notification {
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      val name = applicationInfo.loadLabel(packageManager)
      manager.createNotificationChannel(
        NotificationChannel(CHANNEL, name, NotificationManager.IMPORTANCE_LOW).apply { setShowBadge(false) },
      )
      Notification.Builder(this, CHANNEL)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }
    return builder
      .setContentTitle(title ?: applicationInfo.loadLabel(packageManager))
      .setContentText(text)
      .setSmallIcon(applicationInfo.icon)
      .setOngoing(true)
      .build()
  }

  companion object {
    /** Whether the app was built with it: the config plugin declares it, where the app may work behind others. */
    fun isDeclared(context: Context): Boolean = runCatching {
      context.packageManager.getServiceInfo(android.content.ComponentName(context, SyncService::class.java), 0)
    }.isSuccess

    fun start(context: Context, title: String?, text: String?) {
      val intent = Intent(context, SyncService::class.java).putExtra(TITLE, title).putExtra(TEXT, text)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(intent)
      else context.startService(intent)
    }

    fun stop(context: Context) {
      context.stopService(Intent(context, SyncService::class.java))
    }
  }
}
