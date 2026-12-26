import Capacitor
import UIKit
import UniformTypeIdentifiers

/// JS bridge to a folder the user picks once in iCloud Drive (Files), where run history is kept as one
/// JSON file per run. The app is signed with a free Personal Team, so it has no iCloud container of its
/// own; a picked folder plus a saved bookmark needs no entitlement.
/// JS side: native/src/native-shim.js (window.RoutineHistory).
@objc(RoutineHistoryPlugin)
public class RoutineHistoryPlugin: CAPPlugin, CAPBridgedPlugin, UIDocumentPickerDelegate {
    public let identifier = "RoutineHistoryPlugin"
    public let jsName = "RoutineHistory"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pick", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "list", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "read", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "write", returnType: CAPPluginReturnPromise),
    ]

    private static let bookmarkKey = "routine-history-folder"
    private static let subfolder = "history"
    private var pickCall: CAPPluginCall?
    private let io = DispatchQueue(label: "co.gatho.routine.history")

    // MARK: JS methods

    /// { folder: string|null, ok: bool, error?: string }
    @objc func status(_ call: CAPPluginCall) {
        io.async {
            guard UserDefaults.standard.data(forKey: Self.bookmarkKey) != nil else {
                return call.resolve(["folder": NSNull(), "ok": false])
            }
            do {
                let dir = try self.withFolder { $0 }
                call.resolve(["folder": Self.describe(dir), "ok": true])
            } catch {
                call.resolve(["folder": NSNull(), "ok": false, "error": "\(error.localizedDescription)"])
            }
        }
    }

    /// Opens the folder picker. Resolves { folder } once a folder is chosen; rejects on cancel.
    @objc func pick(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let vc = self.bridge?.viewController else { return call.reject("no view controller") }
            self.pickCall?.reject("superseded")
            self.pickCall = call
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: [UTType.folder])
            picker.delegate = self
            picker.allowsMultipleSelection = false
            vc.present(picker, animated: true)
        }
    }

    /// { files: [{ name, modified (ms), downloaded }] } for the *.json files in the history folder.
    /// Files iCloud hasn't brought down yet are asked for and listed with downloaded: false.
    @objc func list(_ call: CAPPluginCall) {
        io.async {
            do {
                let files: [[String: Any]] = try self.withFolder { dir in
                    let keys: [URLResourceKey] = [.contentModificationDateKey, .ubiquitousItemDownloadingStatusKey]
                    let urls = try FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: keys)
                    return urls.compactMap { url in
                        var name = url.lastPathComponent
                        var downloaded = true
                        // Older iCloud placeholders: ".<name>.icloud"
                        if name.hasPrefix("."), name.hasSuffix(".icloud") {
                            name = String(name.dropFirst().dropLast(".icloud".count))
                            downloaded = false
                        }
                        guard Self.validName(name) else { return nil }
                        let real = dir.appendingPathComponent(name)
                        let values = try? url.resourceValues(forKeys: Set(keys))
                        if let s = values?.ubiquitousItemDownloadingStatus, s != .current, s != .downloaded { downloaded = false }
                        if !downloaded { try? FileManager.default.startDownloadingUbiquitousItem(at: real) }
                        let modified = (values?.contentModificationDate ?? Date.distantPast).timeIntervalSince1970 * 1000
                        return ["name": name, "modified": modified, "downloaded": downloaded]
                    }
                }
                call.resolve(["files": files])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    /// { name } → { data: string }
    @objc func read(_ call: CAPPluginCall) {
        guard let name = call.getString("name"), Self.validName(name) else { return call.reject("bad name") }
        io.async {
            do {
                let text: String = try self.withFolder { dir in
                    let url = dir.appendingPathComponent(name)
                    var result: Result<String, Error> = .failure(CocoaError(.fileReadUnknown))
                    var coordError: NSError?
                    NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &coordError) { u in
                        result = Result { try String(contentsOf: u, encoding: .utf8) }
                    }
                    if let e = coordError { throw e }
                    return try result.get()
                }
                call.resolve(["data": text])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    /// { name, data: string }
    @objc func write(_ call: CAPPluginCall) {
        guard let name = call.getString("name"), Self.validName(name) else { return call.reject("bad name") }
        guard let data = call.getString("data") else { return call.reject("data is required") }
        io.async {
            do {
                try self.withFolder { dir in
                    let url = dir.appendingPathComponent(name)
                    var result: Result<Void, Error> = .success(())
                    var coordError: NSError?
                    NSFileCoordinator().coordinate(writingItemAt: url, options: .forReplacing, error: &coordError) { u in
                        result = Result { try Data(data.utf8).write(to: u, options: .atomic) }
                    }
                    if let e = coordError { throw e }
                    try result.get()
                }
                call.resolve()
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    // MARK: Picker

    public func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard let call = pickCall else { return }
        pickCall = nil
        guard let url = urls.first else { return call.reject("nothing picked") }
        io.async {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            do {
                let bookmark = try url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil)
                UserDefaults.standard.set(bookmark, forKey: Self.bookmarkKey)
                let dir = try self.withFolder { $0 }
                call.resolve(["folder": Self.describe(dir)])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    public func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        pickCall?.reject("cancelled")
        pickCall = nil
    }

    // MARK: Folder access

    /// Resolves the saved bookmark, keeps it fresh, and runs `body` with the history folder (the picked
    /// folder's "history" subfolder, created if missing, or the picked folder itself if it is "history")
    /// while the security-scoped access is open.
    private func withFolder<T>(_ body: (URL) throws -> T) throws -> T {
        guard let bookmark = UserDefaults.standard.data(forKey: Self.bookmarkKey) else {
            throw NSError(domain: "RoutineHistory", code: 1, userInfo: [NSLocalizedDescriptionKey: "No folder chosen"])
        }
        var stale = false
        let root = try URL(resolvingBookmarkData: bookmark, options: [], relativeTo: nil, bookmarkDataIsStale: &stale)
        let scoped = root.startAccessingSecurityScopedResource()
        defer { if scoped { root.stopAccessingSecurityScopedResource() } }
        if stale, let fresh = try? root.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil) {
            UserDefaults.standard.set(fresh, forKey: Self.bookmarkKey)
        }
        let dir = root.lastPathComponent == Self.subfolder ? root : root.appendingPathComponent(Self.subfolder, isDirectory: true)
        if !FileManager.default.fileExists(atPath: dir.path) {
            var coordError: NSError?
            var made: Error?
            NSFileCoordinator().coordinate(writingItemAt: dir, options: [], error: &coordError) { u in
                do { try FileManager.default.createDirectory(at: u, withIntermediateDirectories: true) } catch { made = error }
            }
            if let e = coordError ?? made { throw e }
        }
        return try body(dir)
    }

    private static func describe(_ dir: URL) -> String {
        dir.pathComponents.suffix(3).joined(separator: "/")
    }

    /// Plain file names only: letters, digits, "-", "_", ending in ".json".
    static func validName(_ name: String) -> Bool {
        name.range(of: "^[A-Za-z0-9_-]{1,80}\\.json$", options: .regularExpression) != nil
    }
}
