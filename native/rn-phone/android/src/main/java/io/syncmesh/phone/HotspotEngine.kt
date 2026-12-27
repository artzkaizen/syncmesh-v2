package io.syncmesh.phone

import android.annotation.SuppressLint
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.WifiManager
import android.net.wifi.WifiNetworkSpecifier
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.annotation.RequiresApi
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket

private const val DIAL_MS = 15_000
/** The owner of the phone is asked before it joins, and takes a moment to answer. */
private const val JOIN_MS = 60_000

/** What it takes to join, as it travels to the other phone. */
data class Place(val ssid: String, val passphrase: String, val hosts: List<String>, val port: Int)

/**
 * A network one phone opens and the other joins, with no internet behind it: what an Android phone
 * and an iPhone can both be on. The phone picks its name and password, new each time.
 */
@RequiresApi(Build.VERSION_CODES.O)
@SuppressLint("MissingPermission")
class HotspotEngine(private val context: Context, private val onSocket: (Socket) -> Unit) {
  companion object {
    fun canHost(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
    /** Joining a network just for this app came with Android 10. */
    fun canJoin(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
  }

  private val wifi = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
  private val connectivity =
    context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
  private var reservation: WifiManager.LocalOnlyHotspotReservation? = null
  private var server: ServerSocket? = null
  private var joined: ConnectivityManager.NetworkCallback? = null

  private fun addresses(): Set<String> =
    NetworkInterface.getNetworkInterfaces()?.toList().orEmpty()
      .filter { runCatching { it.isUp && !it.isLoopback }.getOrDefault(false) }
      .flatMap { it.inetAddresses.toList() }
      .filter { it is Inet4Address && it.isSiteLocalAddress }
      .mapNotNull { it.hostAddress }
      .toSet()

  /** Many phones leave the Wi-Fi they are on to open a hotspot, and with it the internet. */
  private fun wouldCutWifi(): Boolean {
    val onWifi = connectivity.getNetworkCapabilities(connectivity.activeNetwork)
      ?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
    if (!onWifi) return false
    return Build.VERSION.SDK_INT < Build.VERSION_CODES.R || !wifi.isStaApConcurrencySupported
  }

  fun host(done: (Result<Place>) -> Unit) {
    stop()
    if (wouldCutWifi())
      return done(Result.failure(RadioFailedException("a hotspot would cut this phone's own Wi-Fi")))
    val before = addresses()
    val callback = object : WifiManager.LocalOnlyHotspotCallback() {
      override fun onStarted(opened: WifiManager.LocalOnlyHotspotReservation) {
        reservation = opened
        done(runCatching { place(opened, before) })
      }

      override fun onFailed(reason: Int) =
        done(Result.failure(RadioFailedException("the phone opened no hotspot (reason $reason)")))
    }
    runCatching { wifi.startLocalOnlyHotspot(callback, Handler(Looper.getMainLooper())) }
      .onFailure { done(Result.failure(RadioFailedException(it.message ?: "no hotspot"))) }
  }

  private fun place(opened: WifiManager.LocalOnlyHotspotReservation, before: Set<String>): Place {
    val listening = ServerSocket(0)
    server = listening
    Thread({
      try {
        while (true) onSocket(listening.accept())
      } catch (_: java.io.IOException) {
        // stopped, which closes it
      }
    }, "syncmesh-hotspot-accept").start()
    val (ssid, passphrase) = credentials(opened)
    // the address that came with the hotspot; where it cannot be told apart, all of them are tried
    val now = addresses()
    val hosts = (now - before).ifEmpty { now }
    return Place(ssid, passphrase, hosts.toList(), listening.localPort)
  }

  @Suppress("DEPRECATION")
  private fun credentials(opened: WifiManager.LocalOnlyHotspotReservation): Pair<String, String> {
    val made = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      val config = opened.softApConfiguration
      val ssid = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
        config.wifiSsid?.toString()?.removeSurrounding("\"") else config.ssid
      Pair(ssid, config.passphrase)
    } else {
      val config = opened.wifiConfiguration
      Pair(config?.SSID, config?.preSharedKey)
    }
    val ssid = made.first ?: throw RadioFailedException("the hotspot has no name")
    return Pair(ssid, made.second ?: throw RadioFailedException("the hotspot has no password"))
  }

  /** Joins what another phone opened, and connects to it there. */
  @RequiresApi(Build.VERSION_CODES.Q)
  fun join(place: Place, done: (Result<Socket>) -> Unit) {
    stop()
    val specifier = WifiNetworkSpecifier.Builder()
      .setSsid(place.ssid)
      .setWpa2Passphrase(place.passphrase)
      .build()
    val request = NetworkRequest.Builder()
      .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
      .removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
      .setNetworkSpecifier(specifier)
      .build()
    val callback = object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) {
        Thread({ done(dial(network, place)) }, "syncmesh-hotspot-dial").start()
      }

      override fun onUnavailable() =
        done(Result.failure(PeerUnreachableException("the network was not joined")))
    }
    joined = callback
    connectivity.requestNetwork(request, callback, JOIN_MS)
  }

  private fun dial(network: Network, place: Place): Result<Socket> {
    var failed: Throwable = PeerUnreachableException("no address was given")
    for (host in place.hosts) {
      val socket = network.socketFactory.createSocket()
      try {
        socket.connect(InetSocketAddress(host, place.port), DIAL_MS / place.hosts.size)
        return Result.success(socket)
      } catch (error: java.io.IOException) {
        socket.close()
        failed = PeerUnreachableException(error.message ?: host)
      }
    }
    return Result.failure(failed)
  }

  fun stop() {
    joined?.let { runCatching { connectivity.unregisterNetworkCallback(it) } }
    joined = null
    runCatching { server?.close() }
    server = null
    reservation?.close()
    reservation = null
  }
}
