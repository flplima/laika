import Foundation

/// Persistent device log store: maintains up to 5,000 log lines in a single
/// file (`laika_app_logs.txt` in Documents), separated by app launch markers.
public final class LogStore {
    public static let shared = LogStore()

    private let maxLines = 5000
    private let queue = DispatchQueue(label: "app.laika.logstore", qos: .utility)
    private let logFileURL: URL

    private init() {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        logFileURL = docs.appendingPathComponent("laika_app_logs.txt")
    }

    /// Marks the start of a new app run session.
    public func startNewRun() {
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyy-MM-dd HH:mm:ss.SSS"
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        let timestamp = formatter.string(from: Date())

        let marker = "\n=== APP LAUNCH [\(timestamp) UTC] ===\n"
        appendRaw(marker)
        NSLog("[LogStore] Started new app run session at %@", timestamp)
    }

    /// Appends a structured log line.
    public func log(_ level: String, _ message: String) {
        let formatter = DateFormatter()
        formatter.dateFormat = "HH:mm:ss.SSS"
        let timestamp = formatter.string(from: Date())
        let line = "[\(timestamp)] [\(level.uppercased())] \(message)\n"

        appendRaw(line)
        NSLog("[Laika] [\(level.uppercased())] %@", message)
    }

    /// Reads all stored logs (up to 5,000 lines).
    public func readAllLogs() -> String {
        return queue.sync {
            guard let content = try? String(contentsOf: logFileURL, encoding: .utf8),
                  !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return "No logs recorded."
            }
            return content
        }
    }

    /// Reads only the logs from the current/last app launch session.
    public func readLastRunLogs() -> String {
        return queue.sync {
            guard let content = try? String(contentsOf: logFileURL, encoding: .utf8),
                  !content.isEmpty else {
                return "No logs recorded."
            }

            let marker = "=== APP LAUNCH"
            if let range = content.range(of: marker, options: .backwards) {
                return String(content[range.lowerBound...])
            }
            return content
        }
    }

    private func appendRaw(_ text: String) {
        queue.async {
            do {
                if !FileManager.default.fileExists(atPath: self.logFileURL.path) {
                    try text.write(to: self.logFileURL, atomically: true, encoding: .utf8)
                    return
                }

                let handle = try FileHandle(forWritingTo: self.logFileURL)
                handle.seekToEndOfFile()
                if let data = text.data(using: .utf8) {
                    handle.write(data)
                }
                handle.closeFile()

                self.trimIfNeeded()
            } catch {
                NSLog("[LogStore] Error writing to log file: %@", error.localizedDescription)
            }
        }
    }

    private func trimIfNeeded() {
        guard let content = try? String(contentsOf: logFileURL, encoding: .utf8) else { return }
        let lines = content.components(separatedBy: "\n")
        if lines.count > maxLines {
            let trimmed = lines.suffix(maxLines).joined(separator: "\n")
            try? trimmed.write(to: logFileURL, atomically: true, encoding: .utf8)
        }
    }
}
