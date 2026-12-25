import Foundation
import Network
import NetworkExtension

/// A network another phone opened, with no internet behind it. An iPhone can join one and never
/// open one, so between an iPhone and an Android phone it is always the Android phone's.
///
/// The system asks the owner before it joins, each time: the name and the password are new each
/// time, so there is nothing it could remember.
final class HotspotEngine {
  static let radio = "hotspot"
  private static let dialSeconds = 15.0

  private let queue: DispatchQueue
  private var joined: String?

  init(queue: DispatchQueue) {
    self.queue = queue
  }

  func join(
    ssid: String, passphrase: String, hosts: [String], port: UInt16,
    done: @escaping (Result<P2pPath, Error>) -> Void
  ) {
    stop()
    let wanted = NEHotspotConfiguration(ssid: ssid, passphrase: passphrase, isWEP: false)
    // left when the app stops using it, and not kept among the owner's networks
    wanted.joinOnce = true
    joined = ssid
    NEHotspotConfigurationManager.shared.apply(wanted) { [weak self] error in
      guard let self else { return }
      self.queue.async {
        let already = (error as NSError?)?.code == NEHotspotConfigurationError.alreadyAssociated.rawValue
        if let error, !already {
          self.joined = nil
          done(.failure(P2pPeerUnreachableException(error.localizedDescription)))
          return
        }
        self.dial(hosts[...], port: port, done: done)
      }
    }
  }

  /// One address after the other: which of them is the hotspot's is not always known where it opened.
  private func dial(
    _ hosts: ArraySlice<String>, port: UInt16, done: @escaping (Result<P2pPath, Error>) -> Void
  ) {
    guard let host = hosts.first else {
      done(.failure(P2pPeerUnreachableException("nobody answered on the network")))
      return
    }
    let parameters = NWParameters.tcp
    // the hotspot has no internet, and the system would rather send this over mobile data
    parameters.requiredInterfaceType = .wifi
    let connection = NWConnection(
      host: .init(host), port: .init(integerLiteral: port), using: parameters)
    var settled = false
    let settle: (Bool) -> Void = { [weak self] ready in
      guard let self, !settled else { return }
      settled = true
      guard ready else {
        connection.cancel()
        self.dial(hosts.dropFirst(), port: port, done: done)
        return
      }
      done(
        .success(
          P2pPath(
            handle: UUID().uuidString, peer: host, radio: Self.radio, connection: connection,
            queue: self.queue)))
    }
    connection.stateUpdateHandler = { state in
      switch state {
      case .ready: settle(true)
      case .failed, .cancelled: settle(false)
      default: break
      }
    }
    connection.start(queue: queue)
    queue.asyncAfter(deadline: .now() + Self.dialSeconds / Double(hosts.count)) { settle(false) }
  }

  func stop() {
    guard let ssid = joined else { return }
    joined = nil
    NEHotspotConfigurationManager.shared.removeConfiguration(forSSID: ssid)
  }
}
