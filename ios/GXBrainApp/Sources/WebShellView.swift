import SwiftUI
import WebKit

struct WebShellView: UIViewControllerRepresentable {
    let serverURL: URL
    let protectPassphrase: Bool
    let openSettings: () -> Void

    func makeUIViewController(context: Context) -> WebShellController {
        WebShellController(serverURL: serverURL)
    }

    func updateUIViewController(_ controller: WebShellController, context: Context) {
        controller.protectPassphrase = protectPassphrase
        controller.openSettings = openSettings
    }

    static func dismantleUIViewController(_ controller: WebShellController, coordinator: ()) {
        controller.invalidate()
    }
}

final class WebShellController: UIViewController, WKNavigationDelegate, WKUIDelegate,
    WKScriptMessageHandler, UIGestureRecognizerDelegate {

    private static let lights = KeepSmileBLE()
    private let serverURL: URL
    private let origin: URL
    private let keychain: KeychainBridge
    private let loadingCover = UIView()
    private let retryButton = UIButton(type: .system)
    private var webView: WKWebView?
    private var currentNavigation: WKNavigation?
    var protectPassphrase = true
    var openSettings: (() -> Void)?

    init(serverURL: URL) {
        self.serverURL = serverURL
        var components = URLComponents(url: serverURL, resolvingAgainstBaseURL: false)!
        components.scheme = "https"
        components.host = components.host?.lowercased()
        components.path = ""
        if components.port == 443 { components.port = nil }
        origin = components.url!
        keychain = KeychainBridge(origin: components.string!)
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("Use init(serverURL:)") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .gxGraphite

        let configuration = WKWebViewConfiguration()
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.userContentController.add(self, name: "gxbrain")
        configuration.userContentController.addUserScript(
            WKUserScript(source: bridgeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )
        let browser = WKWebView(frame: .zero, configuration: configuration)
        browser.navigationDelegate = self
        browser.uiDelegate = self
        browser.allowsLinkPreview = false
        browser.isOpaque = false
        browser.backgroundColor = .gxGraphite
        browser.underPageBackgroundColor = .gxGraphite
        browser.scrollView.backgroundColor = .gxGraphite
        browser.scrollView.contentInsetAdjustmentBehavior = .never
        webView = browser

        loadingCover.backgroundColor = .gxGraphite
        retryButton.setTitle("Couldn’t load GXBrain. Tap to retry.", for: .normal)
        retryButton.addTarget(self, action: #selector(loadServer), for: .touchUpInside)
        let settingsButton = UIButton(type: .system)
        settingsButton.setTitle("Settings", for: .normal)
        settingsButton.addTarget(self, action: #selector(showSettings), for: .touchUpInside)
        let buttons = UIStackView(arrangedSubviews: [retryButton, settingsButton])
        buttons.axis = .vertical
        buttons.spacing = 8
        buttons.translatesAutoresizingMaskIntoConstraints = false
        loadingCover.addSubview(buttons)

        pinToEdges(browser)
        pinToEdges(loadingCover)
        NSLayoutConstraint.activate([
            buttons.centerXAnchor.constraint(equalTo: loadingCover.centerXAnchor),
            buttons.centerYAnchor.constraint(equalTo: loadingCover.centerYAnchor),
            retryButton.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
            settingsButton.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        ])
        let longPress = UILongPressGestureRecognizer(target: self, action: #selector(handleLongPress(_:)))
        longPress.minimumPressDuration = 1
        longPress.cancelsTouchesInView = false
        longPress.delegate = self
        view.addGestureRecognizer(longPress)
        loadServer()
    }

    private func pinToEdges(_ child: UIView) {
        child.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(child)
        NSLayoutConstraint.activate([
            child.topAnchor.constraint(equalTo: view.topAnchor),
            child.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            child.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            child.trailingAnchor.constraint(equalTo: view.trailingAnchor)
        ])
    }

    @objc private func loadServer() {
        retryButton.isHidden = true
        loadingCover.isHidden = false
        currentNavigation = webView?.load(URLRequest(url: serverURL))
    }

    @objc private func showSettings() { openSettings?() }

    @objc private func handleLongPress(_ gesture: UILongPressGestureRecognizer) {
        if gesture.state == .began { showSettings() }
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
        true
    }

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    func invalidate() {
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "gxbrain")
        webView?.stopLoading()
        webView = nil
    }

    private func matchesOrigin(scheme: String?, host: String?, port: Int?) -> Bool {
        scheme?.lowercased() == "https" && host?.lowercased() == origin.host
            && (port == 0 ? 443 : port ?? 443) == (origin.port ?? 443)
    }

    private func matchesOrigin(_ securityOrigin: WKSecurityOrigin) -> Bool {
        matchesOrigin(scheme: securityOrigin.protocol, host: securityOrigin.host, port: securityOrigin.port)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if matchesOrigin(scheme: url.scheme, host: url.host, port: url.port) {
            if action.targetFrame == nil {
                decisionHandler(.cancel)
                webView.load(action.request)
            } else {
                decisionHandler(.allow)
            }
            return
        }
        if action.targetFrame?.isMainFrame != false, action.navigationType == .linkActivated,
           ["https", "http"].contains(url.scheme?.lowercased() ?? "") {
            UIApplication.shared.open(url)
        }
        // Embedded frames may load, but get no bridge or microphone access.
        decisionHandler(action.targetFrame?.isMainFrame == false ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if navigation === currentNavigation { loadingCover.isHidden = true }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if navigation === currentNavigation { retryButton.isHidden = false }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if navigation === currentNavigation { retryButton.isHidden = false }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        loadingCover.isHidden = false
        retryButton.isHidden = false
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(frame.isMainFrame && matchesOrigin(origin) && type == .microphone ? .grant : .deny)
    }

    private func shareVaultBackup(_ json: String, completion: @escaping (Bool, String?) -> Void) {
        guard presentedViewController == nil else {
            completion(false, "Close the open sheet before exporting another backup.")
            return
        }

        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let file = directory.appendingPathComponent("gxbrain-vault.json")
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
            try Data(json.utf8).write(to: file, options: .atomic)
        } catch {
            try? FileManager.default.removeItem(at: directory)
            completion(false, "Couldn’t prepare the encrypted backup.")
            return
        }

        let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        sheet.completionWithItemsHandler = { _, completed, _, error in
            try? FileManager.default.removeItem(at: directory)
            completion(completed, error == nil ? nil : "Couldn’t share the encrypted backup.")
        }
        present(sheet, animated: true)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let frame = message.frameInfo
        guard frame.isMainFrame, matchesOrigin(frame.securityOrigin),
              let body = message.body as? [String: Any],
              let id = body["id"] as? String,
              let method = body["method"] as? String,
              let params = body["params"] as? [Any] else { return }

        func resolve(_ result: Any?, error: String? = nil) {
            self.webView?.callAsyncJavaScript(
                "if (location.origin === expectedOrigin) window.__gxbrainNativeResolve?.(id, result, error);",
                arguments: [
                    "id": id, "result": result ?? NSNull(),
                    "error": (error as Any?) ?? NSNull(), "expectedOrigin": self.origin.absoluteString
                ],
                in: frame, in: .page, completionHandler: nil
            )
        }

        switch method {
        case "sendLightFrames":
            guard let frames = params.first as? [String],
                  params.count == 1 || (params.count == 2 && params[1] is String) else {
                resolve(["ok": false, "error": "Invalid light frame parameters."])
                return
            }
            let prefix = params.dropFirst().first as? String
            Self.lights.send(frames, prefix: prefix?.isEmpty == false ? prefix : nil) { resolve($0) }
        case "bluetoothStatus":
            Self.lights.status { resolve($0) }
        case "shareVaultBackup":
            guard params.count == 1, let json = params.first as? String else {
                resolve(false, error: "Missing encrypted backup.")
                return
            }
            shareVaultBackup(json) { completed, error in resolve(completed, error: error) }
        case "keychainGet", "keychainSet", "keychainDelete":
            guard let key = params.first as? String, !key.isEmpty else {
                resolve(nil, error: "Missing Keychain key.")
                return
            }
            switch method {
            case "keychainGet":
                keychain.get(key) { resolve($0) }
            case "keychainSet":
                guard params.count == 2, let value = params[1] as? String else {
                    resolve(false)
                    return
                }
                keychain.set(key, value: value, protected: protectPassphrase) { resolve($0) }
            default:
                keychain.delete(key) { resolve($0) }
            }
        default:
            resolve(nil, error: "Unknown GXBrain bridge method.")
        }
    }

    private var bridgeScript: String {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1.0"
        let values = try! JSONEncoder().encode([origin.absoluteString, version])
        let metadata = String(decoding: values, as: UTF8.self)
        return #"""
        (() => {
          const [origin, version] = \#(metadata);
          if (location.origin !== origin) return;
          const pending = new Map();
          function call(method, params) {
            return new Promise((resolve, reject) => {
              const id = crypto.randomUUID();
              pending.set(id, { resolve, reject });
              try {
                window.webkit.messageHandlers.gxbrain.postMessage({ id, method, params });
              } catch (error) {
                pending.delete(id);
                reject(error);
              }
            });
          }
          Object.defineProperties(window, {
            __gxbrainNativeResolve: {
              value(id, result, error) {
                const request = pending.get(id);
                if (!request) return;
                pending.delete(id);
                if (error) request.reject(new Error(error));
                else request.resolve(result);
              }
            },
            gxbrainNative: {
              value: Object.freeze({
                platform: 'ios',
                version,
                sendLightFrames(framesHex, deviceNamePrefix) {
                  const params = deviceNamePrefix === undefined ? [framesHex] : [framesHex, deviceNamePrefix];
                  return call('sendLightFrames', params);
                },
                bluetoothStatus: () => call('bluetoothStatus', []),
                shareVaultBackup: json => call('shareVaultBackup', [json]),
                keychainGet: key => call('keychainGet', [key]),
                keychainSet: (key, value) => call('keychainSet', [key, value]),
                keychainDelete: key => call('keychainDelete', [key])
              })
            }
          });
        })();
        """#
    }
}
