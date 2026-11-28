import Foundation
import LocalAuthentication
import Security

final class KeychainBridge {
    private static let queue = DispatchQueue(label: "com.gxbrain.keychain", qos: .userInitiated)
    private let service: String

    init(origin: String) {
        service = "\(Bundle.main.bundleIdentifier ?? "com.gxbrain.app").vault.\(origin)"
    }

    func get(_ key: String, completion: @escaping (String?) -> Void) {
        Self.queue.async {
            let protected = self.read(key, protected: true)
            // A canceled or failed Face ID prompt must never fall through.
            let result = protected.status == errSecItemNotFound
                ? self.read(key, protected: false)
                : protected
            let value = result.status == errSecSuccess
                ? (result.item as? Data).flatMap { String(data: $0, encoding: .utf8) }
                : nil
            DispatchQueue.main.async { completion(value) }
        }
    }

    func set(_ key: String, value: String, protected: Bool, completion: @escaping (Bool) -> Void) {
        Self.queue.async {
            let query = self.query(key, protected: protected)
            let data = [kSecValueData as String: Data(value.utf8)]
            var item = query.merging(data) { _, new in new }
            if protected {
                guard let access = SecAccessControlCreateWithFlags(
                    nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, .userPresence, nil
                ) else {
                    DispatchQueue.main.async { completion(false) }
                    return
                }
                item[kSecAttrAccessControl as String] = access
            } else {
                item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            }

            let added = SecItemAdd(item as CFDictionary, nil)
            let stored = added == errSecDuplicateItem
                ? SecItemUpdate(query as CFDictionary, data as CFDictionary)
                : added
            // Accessibility policies are selected when an item is created.
            // Write the replacement before deleting any item under the old policy.
            let success = stored == errSecSuccess && self.remove(key, protected: !protected)
            if !success && added == errSecSuccess {
                _ = self.remove(key, protected: protected)
            }
            DispatchQueue.main.async { completion(success) }
        }
    }

    func delete(_ key: String, completion: @escaping (Bool) -> Void) {
        Self.queue.async {
            let removedProtected = self.remove(key, protected: true)
            let removedUnprotected = self.remove(key, protected: false)
            DispatchQueue.main.async { completion(removedProtected && removedUnprotected) }
        }
    }

    private func read(_ key: String, protected: Bool) -> (status: OSStatus, item: CFTypeRef?) {
        var query = query(key, protected: protected)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        let context = LAContext()
        context.localizedReason = "Unlock your GXBrain vault passphrase."
        query[kSecUseAuthenticationContext as String] = context
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        return (status, item)
    }

    private func remove(_ key: String, protected: Bool) -> Bool {
        let status = SecItemDelete(query(key, protected: protected) as CFDictionary)
        return status == errSecSuccess || status == errSecItemNotFound
    }

    private func query(_ key: String, protected: Bool) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service + (protected ? ".authenticated" : ".unlocked"),
            kSecAttrAccount as String: key
        ]
    }
}
