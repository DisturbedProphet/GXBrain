import SwiftUI

@main
struct GXBrainApp: App {
    @AppStorage("gxbrain.serverURL") private var storedURL = ""
    @AppStorage("gxbrain.protectPassphrase") private var protectPassphrase = true
    @State private var settingsOpen = false

    var body: some Scene {
        WindowGroup {
            ZStack {
                Color(uiColor: .gxGraphite).ignoresSafeArea()
                if let serverURL = Self.httpsURL(storedURL) {
                    WebShellView(serverURL: serverURL, protectPassphrase: protectPassphrase) {
                        settingsOpen = true
                    }
                    .id(serverURL)
                    .ignoresSafeArea()
                    .sheet(isPresented: $settingsOpen) {
                        settings(firstLaunch: false)
                    }
                } else {
                    settings(firstLaunch: true)
                }
            }
            .preferredColorScheme(.dark)
        }
    }

    private func settings(firstLaunch: Bool) -> some View {
        ServerSettings(serverURL: storedURL, protectPassphrase: protectPassphrase,
                       firstLaunch: firstLaunch) { url, requireAuthentication in
            storedURL = url.absoluteString
            protectPassphrase = requireAuthentication
            settingsOpen = false
        }
    }

    static func httpsURL(_ input: String) -> URL? {
        guard let components = URLComponents(string: input.trimmingCharacters(in: .whitespacesAndNewlines)),
              components.scheme?.lowercased() == "https",
              let host = components.host, !host.isEmpty,
              components.user == nil, components.password == nil,
              components.query == nil, components.fragment == nil,
              components.port.map({ (1...65535).contains($0) }) ?? true else { return nil }
        return components.url
    }
}

private struct ServerSettings: View {
    @Environment(\.dismiss) private var dismiss
    @State var serverURL: String
    @State var protectPassphrase: Bool
    let firstLaunch: Bool
    let save: (URL, Bool) -> Void

    var body: some View {
        NavigationStack {
            Form {
                Section("GXBrain server") {
                    TextField("https://your-server.sslip.io", text: $serverURL)
                        .textContentType(.URL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                Section {
                    Toggle("Protect saved passphrase", isOn: $protectPassphrase)
                } footer: {
                    Text("Use Face ID or your device passcode when reading the vault passphrase. This setting applies the next time the passphrase is saved.")
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color(uiColor: .gxGraphite))
            .navigationTitle(firstLaunch ? "Connect GXBrain" : "Settings")
            .toolbar {
                if !firstLaunch {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { dismiss() }
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(firstLaunch ? "Connect" : "Save") {
                        if let url = GXBrainApp.httpsURL(serverURL) {
                            save(url, protectPassphrase)
                        }
                    }
                    .disabled(GXBrainApp.httpsURL(serverURL) == nil)
                }
            }
        }
    }
}

extension UIColor {
    static let gxGraphite = UIColor(red: 17.0 / 255, green: 19.0 / 255, blue: 21.0 / 255, alpha: 1)
}
