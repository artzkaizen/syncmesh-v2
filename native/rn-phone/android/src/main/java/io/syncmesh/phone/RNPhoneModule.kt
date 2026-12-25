package io.syncmesh.phone

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * What the phone says of itself: whether it charges and whether its owner wants to spare the
 * battery, what the battery's own gauge reads, and the service that keeps the app at work behind
 * others (`RNPhoneModule.swift`).
 */
class RNPhoneModule : Module() {
  private val context: Context
    get() = appContext.reactContext?.applicationContext ?: throw RadioFailedException("there is no app")
  private var receiver: BroadcastReceiver? = null

  override fun definition() = ModuleDefinition {
    Name("RNPhone")

    Events("onPhoneState")

    Function("state") { state() }

    Function("gauge") { gauge() }

    Function("serviceStart") { title: String?, text: String? ->
      // an app may begin it only while it is in front; one that is refused goes on without
      SyncService.isDeclared(context) &&
        runCatching { SyncService.start(context, title, text) }.isSuccess
    }

    Function("serviceStop") { SyncService.stop(context) }

    OnStartObserving {
      val heard = object : BroadcastReceiver() {
        override fun onReceive(from: Context?, intent: Intent?) = sendEvent("onPhoneState", state())
      }
      val filter = IntentFilter().apply {
        addAction(Intent.ACTION_POWER_CONNECTED)
        addAction(Intent.ACTION_POWER_DISCONNECTED)
        addAction(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED)
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
        context.registerReceiver(heard, filter, Context.RECEIVER_NOT_EXPORTED)
      else context.registerReceiver(heard, filter)
      receiver = heard
    }

    OnStopObserving { forget() }

    OnDestroy { forget() }
  }

  private fun forget() {
    receiver?.let { runCatching { context.unregisterReceiver(it) } }
    receiver = null
  }

  private fun state(): Map<String, Any> {
    val battery = context.getSystemService(Context.BATTERY_SERVICE) as BatteryManager
    val power = context.getSystemService(Context.POWER_SERVICE) as PowerManager
    return mapOf("charging" to battery.isCharging, "saver" to power.isPowerSaveMode)
  }

  /** The gauge as the phone has it. A phone that has no such reading leaves it out. */
  private fun gauge(): Map<String, Any?> {
    val battery = context.getSystemService(Context.BATTERY_SERVICE) as BatteryManager
    fun read(property: Int): Int? = battery.getIntProperty(property).takeIf { it != Int.MIN_VALUE && it != 0 }
    val now = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
    return mapOf(
      "microampHours" to read(BatteryManager.BATTERY_PROPERTY_CHARGE_COUNTER),
      "microamps" to read(BatteryManager.BATTERY_PROPERTY_CURRENT_NOW),
      "millivolts" to now?.getIntExtra(BatteryManager.EXTRA_VOLTAGE, 0)?.takeIf { it > 0 },
      "level" to read(BatteryManager.BATTERY_PROPERTY_CAPACITY)?.let { it / 100.0 },
      "charging" to battery.isCharging,
    )
  }
}
