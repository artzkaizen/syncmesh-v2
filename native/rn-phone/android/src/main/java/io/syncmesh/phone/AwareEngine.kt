package io.syncmesh.phone

import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.aware.AttachCallback
import android.net.wifi.aware.DiscoverySession
import android.net.wifi.aware.DiscoverySessionCallback
import android.net.wifi.aware.PeerHandle
import android.net.wifi.aware.PublishConfig
import android.net.wifi.aware.PublishDiscoverySession
import android.net.wifi.aware.SubscribeConfig
import android.net.wifi.aware.SubscribeDiscoverySession
import android.net.wifi.aware.WifiAwareManager
import android.net.wifi.aware.WifiAwareNetworkInfo
import android.net.wifi.aware.WifiAwareNetworkSpecifier
import android.net.wifi.aware.WifiAwareSession
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import androidx.annotation.RequiresApi
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest

/** What the engine tells the module, on whatever thread it happens. */
interface AwareReports {
  fun found(id: String, announces: ByteArray)
  fun lost(id: String)
  /** Somebody opened a path to this device, and said first who it is. */
  fun accepted(id: String, socket: Socket)
  fun failed(why: String)
}

private const val SERVICE = "syncmesh"
private const val DIAL_MS = 20_000

/** The id both ends know a peer by: a digest of what it announces (`AwdlEngine.idFor`). */
fun idFor(announces: ByteArray): String =
  MessageDigest.getInstance("SHA-256").digest(announces).take(16).joinToString("") { "%02x".format(it) }

/**
 * Wi-Fi from phone to phone with no router, between Android phones: Wi-Fi Aware, which is also
 * called NAN.
 *
 * From Android 12, where one listener takes in every peer that comes; before it each one had to be
 * asked for by its handle first. No PIN and no question to the owner. An iPhone asks for both and
 * takes no Android phone even then, so this speaks to Android phones only.
 *
 * What goes over a path is encrypted by the session above it, as on every medium. The passphrase
 * here is made from the room's name, and only keeps other apps' devices off the path.
 */
@RequiresApi(Build.VERSION_CODES.S)
@SuppressLint("MissingPermission")
class AwareEngine(private val context: Context, private val reports: AwareReports) {
  companion object {
    fun isAvailable(context: Context): Boolean =
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        context.packageManager.hasSystemFeature(PackageManager.FEATURE_WIFI_AWARE)
  }

  private val connectivity =
    context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
  private var handler: Handler? = null
  private var session: WifiAwareSession? = null
  private var publishing: PublishDiscoverySession? = null
  private var subscribing: SubscribeDiscoverySession? = null
  private var server: ServerSocket? = null
  private var accepting: ConnectivityManager.NetworkCallback? = null
  private val paths = mutableSetOf<ConnectivityManager.NetworkCallback>()
  private val handles = mutableMapOf<String, PeerHandle>()
  private val names = mutableMapOf<PeerHandle, String>()
  private var announces = ByteArray(0)
  private var room = ""

  /** Eight characters are the least a passphrase has, and 63 the most. */
  private val passphrase get() = idFor(room.toByteArray())

  @Synchronized
  fun publish(service: String, announced: ByteArray, done: (Throwable?) -> Unit) {
    if (announced.size != ANNOUNCE_LENGTH)
      return done(InvalidArgumentException("announces must be $ANNOUNCE_LENGTH bytes"))
    stop()
    room = service
    announces = announced
    val manager = context.getSystemService(Context.WIFI_AWARE_SERVICE) as? WifiAwareManager
    if (manager?.isAvailable != true)
      return done(RadioFailedException("Wi-Fi Aware is not available now: Wi-Fi or location may be off, or a hotspot on"))
    val thread = HandlerThread("syncmesh-aware").apply { start() }
    val on = Handler(thread.looper)
    handler = on
    manager.attach(object : AttachCallback() {
      override fun onAttached(attached: WifiAwareSession) {
        synchronized(this@AwareEngine) {
          if (handler !== on) return attached.close()
          session = attached
          begin(attached, on)
        }
        done(null)
      }

      override fun onAttachFailed() = done(RadioFailedException("the phone did not let this app attach"))
    }, on)
  }

  /** What travels with the service: which room it is, and who. */
  private fun info(): ByteArray = idFor(room.toByteArray()).toByteArray() + announces

  private fun begin(attached: WifiAwareSession, on: Handler) {
    val publish = PublishConfig.Builder().setServiceName(SERVICE).setServiceSpecificInfo(info()).build()
    attached.publish(publish, object : DiscoverySessionCallback() {
      override fun onPublishStarted(started: PublishDiscoverySession) {
        publishing = started
        accept(started)
      }

      override fun onSessionConfigFailed() = reports.failed("the service could not be published")
    }, on)
    val subscribe = SubscribeConfig.Builder().setServiceName(SERVICE).build()
    attached.subscribe(subscribe, object : DiscoverySessionCallback() {
      override fun onSubscribeStarted(started: SubscribeDiscoverySession) {
        subscribing = started
      }

      override fun onServiceDiscovered(peer: PeerHandle, said: ByteArray?, filter: MutableList<ByteArray>?) {
        if (said != null) sighted(peer, said)
      }

      override fun onServiceLost(peer: PeerHandle, reason: Int) {
        val id = synchronized(this@AwareEngine) {
          names.remove(peer)?.also { handles.remove(it) }
        } ?: return
        reports.lost(id)
      }

      override fun onSessionConfigFailed() = reports.failed("this phone could not look for the service")
    }, on)
  }

  private fun sighted(peer: PeerHandle, said: ByteArray) {
    val ours = idFor(room.toByteArray()).toByteArray()
    if (said.size != ours.size + ANNOUNCE_LENGTH) return
    if (!said.copyOf(ours.size).contentEquals(ours)) return
    val theirs = said.copyOfRange(ours.size, said.size)
    val id = idFor(theirs)
    synchronized(this) {
      handles[id] = peer
      names[peer] = id
    }
    reports.found(id, theirs)
  }

  /** One request that takes in every peer that opens a path, for as long as the service is published. */
  private fun accept(on: PublishDiscoverySession) {
    val listening = ServerSocket(0)
    server = listening
    val specifier = WifiAwareNetworkSpecifier.Builder(on)
      .setPskPassphrase(passphrase)
      .setPort(listening.localPort)
      .build()
    val callback = object : ConnectivityManager.NetworkCallback() {}
    accepting = callback
    connectivity.requestNetwork(request(specifier), callback)
    Thread({
      try {
        while (true) welcome(listening.accept())
      } catch (_: java.io.IOException) {
        // stopped, which closes it
      }
    }, "syncmesh-aware-accept").start()
  }

  /** Reads who opened the path, so that it is named as it was found. */
  private fun welcome(socket: Socket) {
    Thread({
      val said = ByteArray(ANNOUNCE_LENGTH)
      try {
        socket.soTimeout = DIAL_MS
        java.io.DataInputStream(socket.getInputStream()).readFully(said)
        socket.soTimeout = 0
        reports.accepted(idFor(said), socket)
      } catch (_: java.io.IOException) {
        socket.close()
      }
    }, "syncmesh-aware-hello").start()
  }

  private fun request(specifier: WifiAwareNetworkSpecifier): NetworkRequest =
    NetworkRequest.Builder()
      .addTransportType(NetworkCapabilities.TRANSPORT_WIFI_AWARE)
      .setNetworkSpecifier(specifier)
      .build()

  /** Opens a path to a peer that was found, and says first who this is. */
  fun connect(id: String, done: (Result<Socket>) -> Unit) {
    val (on, peer) = synchronized(this) { Pair(subscribing as DiscoverySession?, handles[id]) }
    if (on == null || peer == null) return done(Result.failure(PeerUnknownException(id)))
    val specifier = WifiAwareNetworkSpecifier.Builder(on, peer).setPskPassphrase(passphrase).build()
    val callback = object : ConnectivityManager.NetworkCallback() {
      private var settled = false

      private fun settle(result: Result<Socket>) {
        if (settled) return
        settled = true
        if (result.isFailure) release(this)
        done(result)
      }

      override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
        val there = capabilities.transportInfo as? WifiAwareNetworkInfo ?: return
        val address = there.peerIpv6Addr ?: return
        if (settled || there.port == 0) return
        Thread({
          settle(
            runCatching {
              network.socketFactory.createSocket(address, there.port).apply {
                getOutputStream().write(announces)
              }
            }.recoverCatching { throw PeerUnreachableException(it.message ?: "no socket") },
          )
        }, "syncmesh-aware-dial").start()
      }

      override fun onUnavailable() = settle(Result.failure(PeerUnreachableException("the phone gave no path")))

      override fun onLost(network: Network) = release(this)
    }
    synchronized(this) { paths.add(callback) }
    connectivity.requestNetwork(request(specifier), callback, DIAL_MS)
  }

  private fun release(callback: ConnectivityManager.NetworkCallback) {
    synchronized(this) { if (!paths.remove(callback)) return }
    runCatching { connectivity.unregisterNetworkCallback(callback) }
  }

  @Synchronized
  fun stop() {
    for (callback in paths.toList()) release(callback)
    accepting?.let { runCatching { connectivity.unregisterNetworkCallback(it) } }
    accepting = null
    runCatching { server?.close() }
    server = null
    publishing?.close()
    subscribing?.close()
    session?.close()
    publishing = null
    subscribing = null
    session = null
    handler?.looper?.quitSafely()
    handler = null
    handles.clear()
    names.clear()
  }
}
