package io.syncmesh.phone

import android.content.Context
import android.net.wifi.WifiManager
import java.net.DatagramPacket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.MulticastSocket
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.Executors

private const val MOST_ANNOUNCED_BYTES = 8192
private const val DIAL_MS = 10_000

/** What the network engine tells the module, on whatever thread it happens. */
interface LanReports {
  fun heard(bytes: ByteArray, host: String, port: Int)
  fun accepted(socket: Socket)
  fun failed(why: String)
}

/**
 * The network both devices are on: announcements on a multicast group, and frames on a stream of
 * their own (`LanEngine.swift`).
 */
class LanEngine(private val context: Context, private val reports: LanReports) {
  private var group: InetSocketAddress? = null
  private var datagrams: MulticastSocket? = null
  private var server: ServerSocket? = null
  /** One thread for what is announced: a send may block, and JavaScript is not to wait for it. */
  private val announcer = Executors.newSingleThreadExecutor()

  /**
   * Android drops multicast to spare the battery unless an app holds this. It is held while the
   * app is in front; behind, this device is still found, because it goes on announcing itself.
   */
  private val lock = (context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager)
    ?.createMulticastLock("syncmesh")
    ?.apply { setReferenceCounted(false) }

  /** Joins the group and listens; answers the port peers are to be told. */
  @Synchronized
  fun start(host: String, port: Int): Int {
    stop()
    val address = InetSocketAddress(InetAddress.getByName(host), port)
    if (!address.address.isMulticastAddress) throw InvalidArgumentException("$host is not a multicast group")
    val listening = ServerSocket(0)
    val joined = MulticastSocket(port).apply {
      reuseAddress = true
      timeToLive = 1
      val usable = interfaces()
      if (usable.isEmpty()) joinGroup(address, null) else usable.forEach { runCatching { joinGroup(address, it) } }
      usable.firstOrNull()?.let { networkInterface = it }
    }
    group = address
    server = listening
    datagrams = joined
    foreground(true)
    Thread({ accept(listening) }, "syncmesh-lan-accept").start()
    Thread({ listen(joined) }, "syncmesh-lan-listen").start()
    return listening.localPort
  }

  /** The networks a device beside this one may be on: up, able to multicast, and with an address. */
  private fun interfaces(): List<NetworkInterface> =
    NetworkInterface.getNetworkInterfaces()?.toList().orEmpty().filter { each ->
      runCatching {
        each.isUp && !each.isLoopback && !each.isPointToPoint && each.supportsMulticast() &&
          each.inetAddresses.toList().any { it is Inet4Address }
      }.getOrDefault(false)
    }

  private fun accept(from: ServerSocket) {
    try {
      while (true) reports.accepted(from.accept())
    } catch (error: java.io.IOException) {
      if (server === from) reports.failed(error.message ?: "the listener ended")
    }
  }

  private fun listen(on: MulticastSocket) {
    val buffer = ByteArray(MOST_ANNOUNCED_BYTES)
    try {
      while (true) {
        val packet = DatagramPacket(buffer, buffer.size)
        on.receive(packet)
        val host = packet.address?.hostAddress?.substringBefore('%') ?: continue
        if (packet.length > 0) reports.heard(buffer.copyOf(packet.length), host, packet.port)
      }
    } catch (error: java.io.IOException) {
      if (datagrams === on) reports.failed(error.message ?: "the group is gone")
    }
  }

  /** One announcement. They repeat, so one that does not leave costs a beat and nothing else. */
  fun announce(bytes: ByteArray) {
    val to = group ?: return
    val on = datagrams ?: return
    announcer.execute { runCatching { on.send(DatagramPacket(bytes, bytes.size, to)) } }
  }

  fun dial(host: String, port: Int): Socket {
    val socket = Socket()
    try {
      socket.connect(InetSocketAddress(host, port), DIAL_MS)
    } catch (error: java.io.IOException) {
      socket.close()
      throw PeerUnreachableException(error.message ?: "$host:$port")
    }
    return socket
  }

  fun foreground(inFront: Boolean) {
    runCatching {
      if (inFront && datagrams != null) lock?.acquire() else if (lock?.isHeld == true) lock.release()
    }
  }

  @Synchronized
  fun stop() {
    val (before, listening) = Pair(datagrams, server)
    datagrams = null
    server = null
    group = null
    before?.close()
    runCatching { listening?.close() }
    foreground(false)
  }
}
