package io.syncmesh.phone

import java.net.Socket
import java.util.UUID
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/** The characters a peer opens an accepted path with to say who it is: its id, in hex. */
const val ANNOUNCE_LENGTH = 64
private const val CHUNK_BYTES = 65_536
/** What is kept for a JavaScript that is not reading yet; past it the path ends. */
private const val MOST_HELD_BYTES = 1024 * 1024

/**
 * One open socket, and what of it is this module's: it holds what arrives until JavaScript reads,
 * writes one thing after another, and says once that it is over (`P2pPath.swift`).
 */
class SocketPath(
  /** What the peer is known by in JavaScript: the same id it was found under. */
  val peer: String,
  val radio: String,
  private val socket: Socket,
  private val onData: (SocketPath, ByteArray) -> Unit,
  private val onClosed: (SocketPath) -> Unit,
) {
  val handle: String = UUID.randomUUID().toString()
  private val writer: ExecutorService = Executors.newSingleThreadExecutor()
  private val lock = Any()
  private var paused = true
  private var held = 0
  private val backlog = ArrayDeque<ByteArray>()
  private var closed = false

  fun start() {
    socket.tcpNoDelay = true
    Thread({ read() }, "syncmesh-$radio").start()
  }

  private fun read() {
    val buffer = ByteArray(CHUNK_BYTES)
    try {
      val input = socket.getInputStream()
      while (true) {
        val count = input.read(buffer)
        if (count < 0) break
        if (count > 0 && !deliver(buffer.copyOf(count))) break
      }
    } catch (_: java.io.IOException) {
      // the peer went away, which on a radio is weather; the close below says so
    }
    close()
  }

  /** Whether the path goes on: a stranger does not get to decide how much memory it takes. */
  private fun deliver(bytes: ByteArray): Boolean {
    synchronized(lock) {
      if (paused) {
        held += bytes.size
        backlog.addLast(bytes)
        return held <= MOST_HELD_BYTES
      }
      onData(this, bytes)
    }
    return true
  }

  /** JavaScript reads from now on: what was held goes first, in its order. */
  fun resume() {
    synchronized(lock) {
      if (!paused) return
      while (backlog.isNotEmpty()) onData(this, backlog.removeFirst())
      paused = false
      if (closed) onClosed(this)
    }
  }

  fun send(bytes: ByteArray, done: (Throwable?) -> Unit) {
    synchronized(lock) {
      if (closed) return done(PathClosedException(handle))
      writer.execute {
        val failed = runCatching {
          socket.getOutputStream().apply {
            write(bytes)
            flush()
          }
        }.exceptionOrNull()
        done(failed?.let { WriteFailedException(it.message ?: "the socket is gone") })
      }
    }
  }

  fun close() {
    synchronized(lock) {
      if (closed) return
      closed = true
      runCatching { socket.close() }
      writer.shutdown()
      // one that nobody reads yet says it when somebody does, after what it held
      if (!paused) onClosed(this)
    }
  }
}
