import ExpoModulesCore
import UIKit

/// What the phone says of itself: whether it charges, whether its owner wants to spare the battery,
/// and how full it is (`RNPhoneModule.kt`).
public final class RNPhoneModule: Module {
  public func definition() -> ModuleDefinition {
    Name("RNPhone")

    Events("onPhoneState")

    Function("state") { () -> [String: Bool] in self.state() }

    /// An iPhone tells an app only how full it is, in steps; what a radio uses is read with Xcode's
    /// power profiler instead.
    Function("gauge") { () -> [String: Any] in
      let level = UIDevice.current.batteryLevel
      var read: [String: Any] = ["charging": self.state()["charging"] ?? false]
      if level >= 0 { read["level"] = Double(level) }
      return read
    }

    /// Nothing to start: the system wakes the app for its Bluetooth by itself, where it declares that.
    Function("serviceStart") { (_: String?, _: String?) -> Bool in false }
    Function("serviceStop") {}

    OnCreate { DispatchQueue.main.async { UIDevice.current.isBatteryMonitoringEnabled = true } }

    OnStartObserving {
      for name in Self.changes {
        NotificationCenter.default.addObserver(
          self, selector: #selector(self.changed), name: name, object: nil)
      }
    }

    OnStopObserving {
      for name in Self.changes {
        NotificationCenter.default.removeObserver(self, name: name, object: nil)
      }
    }
  }

  private static let changes: [Notification.Name] = [
    .NSProcessInfoPowerStateDidChange, UIDevice.batteryStateDidChangeNotification,
  ]

  @objc private func changed() {
    sendEvent("onPhoneState", state())
  }

  private func state() -> [String: Bool] {
    let battery = UIDevice.current.batteryState
    return [
      "charging": battery == .charging || battery == .full,
      "saver": ProcessInfo.processInfo.isLowPowerModeEnabled,
    ]
  }
}
