package io.syncmesh.phone

import android.content.Context
import android.os.Build
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

private const val AWARE = "wifi-aware"
private const val LAN = "lan"
private const val HOTSPOT = "hotspot"

/**
 * The Wi-Fi of an Android phone, in the words of `RNWifiModule.swift`: the network it is on, the
 * one from phone to phone, and one it opens itself. Each does five things and no more: it finds a
 * device, connects, sends, receives, and says that somebody is gone.
 */
class RNWifiModule : Module() {
  private val context: Context
    get() = appContext.reactContext?.applicationContext ?: throw RadioFailedException("there is no app")
  private val paths = ConcurrentHashMap<String, SocketPath>()
  /** What may wait for a network, off the thread JavaScript calls on. */
  private val work = Executors.newCachedThreadPool()
  private var lan: LanEngine? = null
  private var aware: AwareEngine? = null
  private var hotspot: HotspotEngine? = null

  override fun definition() = ModuleDefinition {
    Name("RNWifi")

    Events(
      "onPeerFound", "onPeerLost", "onPath", "onPathData", "onPathClosed", "onRadioFailed",
      "onAnnouncement", "onLanConnection", "onLanData", "onLanClosed",
      "onHotspotConnection", "onHotspotData", "onHotspotClosed",
    )

    Function("supports") { radio: String -> radio == AWARE && AwareEngine.isAvailable(context) }

    AsyncFunction("publish") { radio: String, service: String, announces: ByteArray, promise: Promise ->
      awareFor(radio).publish(service, announces) { settle(promise, it) }
    }

    AsyncFunction("connect") { radio: String, peer: String, promise: Promise ->
      awareFor(radio).connect(peer) { opened ->
        opened.fold({ promise.resolve(hold(it, peer, AWARE).handle) }, { reject(promise, it) })
      }
    }

    AsyncFunction("send") { handle: String, bytes: ByteArray, promise: Promise ->
      val path = paths[handle] ?: return@AsyncFunction promise.reject(PathUnknownException(handle))
      path.send(bytes) { settle(promise, it) }
    }

    Function("resume") { handle: String -> paths[handle]?.resume() }

    Function("closePath") { handle: String -> paths.remove(handle)?.close() }

    AsyncFunction("stop") { radio: String ->
      endAll(radio)
      if (radio == AWARE && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) aware?.stop()
    }

    Function("lanSupports") { true }

    AsyncFunction("lanStart") { group: String, groupPort: Int -> lanEngine().start(group, groupPort) }

    Function("lanAnnounce") { bytes: ByteArray -> lan?.announce(bytes) }

    AsyncFunction("lanDial") { host: String, port: Int, promise: Promise ->
      work.execute {
        runCatching { hold(lanEngine().dial(host, port), "$host:$port", LAN) }
          .fold({ promise.resolve(it.handle) }, { reject(promise, it) })
      }
    }

    AsyncFunction("lanStop") {
      endAll(LAN)
      lan?.stop()
    }

    Function("hotspotSupports") {
      mapOf("host" to HotspotEngine.canHost(), "join" to HotspotEngine.canJoin())
    }

    AsyncFunction("hotspotHost") { promise: Promise ->
      if (!HotspotEngine.canHost()) return@AsyncFunction promise.reject(UnsupportedException(HOTSPOT))
      hotspotEngine().host { opened ->
        opened.fold({
          promise.resolve(
            mapOf("ssid" to it.ssid, "passphrase" to it.passphrase, "hosts" to it.hosts, "port" to it.port),
          )
        }, { reject(promise, it) })
      }
    }

    AsyncFunction("hotspotJoin") { ssid: String, passphrase: String, hosts: List<String>, port: Int, promise: Promise ->
      if (!HotspotEngine.canJoin() || Build.VERSION.SDK_INT < Build.VERSION_CODES.Q)
        return@AsyncFunction promise.reject(UnsupportedException(HOTSPOT))
      hotspotEngine().join(Place(ssid, passphrase, hosts, port)) { opened ->
        opened.fold({ promise.resolve(hold(it, ssid, HOTSPOT).handle) }, { reject(promise, it) })
      }
    }

    AsyncFunction("hotspotStop") {
      endAll(HOTSPOT)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) hotspot?.stop()
    }

    OnActivityEntersForeground { lan?.foreground(true) }
    OnActivityEntersBackground { lan?.foreground(false) }

    OnDestroy {
      for (path in paths.values) path.close()
      lan?.stop()
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) aware?.stop()
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) hotspot?.stop()
    }
  }

  private fun settle(promise: Promise, failed: Throwable?) {
    if (failed == null) promise.resolve(null) else reject(promise, failed)
  }

  private fun reject(promise: Promise, cause: Throwable) {
    promise.reject(cause as? CodedException ?: PeerUnreachableException(cause.message ?: "it failed"))
  }

  /** A path JavaScript may read from now on; its events name the radio it is on. */
  private fun hold(socket: Socket, peer: String, radio: String): SocketPath {
    val path = SocketPath(peer, radio, socket, onData = ::arrived, onClosed = ::ended)
    paths[path.handle] = path
    path.start()
    return path
  }

  /** Each kind of path has events of its own, so nobody hears another's. */
  private fun eventsOf(path: SocketPath): String = when (path.radio) {
    AWARE -> "onPath"
    LAN -> "onLan"
    else -> "onHotspot"
  }

  private fun arrived(path: SocketPath, bytes: ByteArray) =
    sendEvent(
      "${eventsOf(path)}Data",
      mapOf("protocol" to path.radio, "path" to path.handle, "bytes" to bytes),
    )

  private fun ended(path: SocketPath) {
    paths.remove(path.handle)
    sendEvent(
      "${eventsOf(path)}Closed",
      mapOf("protocol" to path.radio, "path" to path.handle),
    )
  }

  private fun endAll(radio: String) {
    for (path in paths.values) if (path.radio == radio) path.close()
  }

  private fun failed(radio: String, why: String) =
    sendEvent("onRadioFailed", mapOf("protocol" to radio, "why" to why))

  private fun awareFor(radio: String): AwareEngine {
    if (radio != AWARE || !AwareEngine.isAvailable(context) || Build.VERSION.SDK_INT < Build.VERSION_CODES.S)
      throw UnsupportedException(radio)
    return aware ?: AwareEngine(context, object : AwareReports {
      override fun found(id: String, announces: ByteArray) =
        sendEvent("onPeerFound", mapOf("protocol" to AWARE, "id" to id, "announces" to announces))

      override fun lost(id: String) = sendEvent("onPeerLost", mapOf("protocol" to AWARE, "id" to id))

      override fun accepted(id: String, socket: Socket) {
        val path = hold(socket, id, AWARE)
        sendEvent("onPath", mapOf("protocol" to AWARE, "path" to path.handle, "from" to id))
      }

      override fun failed(why: String) = failed(AWARE, why)
    }).also { aware = it }
  }

  private fun lanEngine(): LanEngine =
    lan ?: LanEngine(context, object : LanReports {
      override fun heard(bytes: ByteArray, host: String, port: Int) =
        sendEvent("onAnnouncement", mapOf("bytes" to bytes, "host" to host, "port" to port))

      override fun accepted(socket: Socket) {
        val from = socket.remoteSocketAddress as InetSocketAddress
        val host = from.address?.hostAddress?.substringBefore('%').orEmpty()
        val path = hold(socket, "$host:${from.port}", LAN)
        sendEvent("onLanConnection", mapOf("path" to path.handle, "host" to host, "port" to from.port))
      }

      override fun failed(why: String) = failed(LAN, why)
    }).also { lan = it }

  private fun hotspotEngine(): HotspotEngine {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) throw UnsupportedException(HOTSPOT)
    return hotspot ?: HotspotEngine(context) { socket ->
      val path = hold(socket, HOTSPOT, HOTSPOT)
      sendEvent("onHotspotConnection", mapOf("path" to path.handle))
    }.also { hotspot = it }
  }
}
