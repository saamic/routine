import SwiftUI
import Capacitor

public struct CapacitorView: UIViewControllerRepresentable {
    public func makeUIViewController(context: Context) -> RoutineBridgeViewController {
        RoutineBridgeViewController()
    }

    public func updateUIViewController(_ vc: RoutineBridgeViewController, context: Context) {}
}
