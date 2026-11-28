import CoreBluetooth
import Foundation

// WebKit, the command queue and CoreBluetooth all use the main queue.
final class KeepSmileBLE: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate {
    // CoreBluetooth can report Bluetooth-base UUIDs in either representation.
    private static let services = [
        CBUUID(string: "AFD0"),
        CBUUID(string: "0000afd0-0000-1000-8000-00805f9b34fb")
    ]
    private static let characteristics = [
        CBUUID(string: "AFD1"),
        CBUUID(string: "0000afd1-0000-1000-8000-00805f9b34fb")
    ]
    private static let knownPrefixes = ["KS03", "KeepSmile", "ELK-BLEDOM"]
    private static let cacheKey = "gxbrain.keepSmilePeripheral"

    private struct Command {
        let id = UUID()
        let frames: [Data]
        let prefix: String?
        let complete: ([String: Any]) -> Void

        var cacheKey: String {
            KeepSmileBLE.cacheKey + (prefix.map { "." + $0.lowercased() } ?? "")
        }
    }

    private enum Phase { case idle, scanning, connecting, discovering, writing }

    private lazy var central = CBCentralManager(delegate: self, queue: .main, options: [
        CBCentralManagerOptionShowPowerAlertKey: false
    ])
    private var pending: [Command] = []
    private var active: Command?
    private var phase: Phase = .idle
    private var timeout: DispatchWorkItem?
    private var peripheral: CBPeripheral?
    private var draining: CBPeripheral?
    private var deviceName: String?
    private var characteristic: CBCharacteristic?
    private var writeType: CBCharacteristicWriteType = .withoutResponse
    private var frameIndex = 0
    private var readyToWrite = false
    private var awaitingResponse = false

    func status(completion: @escaping ([String: Any]) -> Void) {
        if central.state == .unknown {
            // The first status query also starts the central manager.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                completion(self.statusSnapshot())
            }
        } else {
            completion(statusSnapshot())
        }
    }

    private func statusSnapshot() -> [String: Any] {
        var result = ["state": stateName]
        if peripheral?.state == .connected, let deviceName {
            result["connectedDevice"] = deviceName
        }
        return result
    }

    private var stateName: String {
        switch central.state {
        case .poweredOn: return "poweredOn"
        case .poweredOff: return "poweredOff"
        case .unauthorized: return "unauthorized"
        case .unsupported: return "unsupported"
        default: return "unknown"
        }
    }

    func send(_ hexFrames: [String], prefix: String?, completion: @escaping ([String: Any]) -> Void) {
        let frames = hexFrames.compactMap(Self.decodeHex)
        guard !frames.isEmpty, frames.count == hexFrames.count else {
            completion(["ok": false, "error": "Expected a nonempty array of hexadecimal BLE frames."])
            return
        }

        pending.append(Command(frames: frames, prefix: prefix, complete: completion))
        startNext()
    }

    private static func decodeHex(_ value: String) -> Data? {
        let bytes = Array(value.utf8)
        guard !bytes.isEmpty, bytes.count.isMultiple(of: 2) else { return nil }
        func nibble(_ byte: UInt8) -> UInt8? {
            switch byte {
            case 48...57: return byte - 48
            case 65...70: return byte - 55
            case 97...102: return byte - 87
            default: return nil
            }
        }
        var data = Data()
        for index in stride(from: 0, to: bytes.count, by: 2) {
            guard let high = nibble(bytes[index]), let low = nibble(bytes[index + 1]) else { return nil }
            data.append((high << 4) | low)
        }
        return data
    }

    private func startNext() {
        guard active == nil, !pending.isEmpty else { return }
        let command = pending.removeFirst()
        active = command
        let timer = DispatchWorkItem { [weak self] in
            guard let self, self.active?.id == command.id else { return }
            self.finish(error: "Bluetooth command timed out.")
        }
        timeout = timer
        DispatchQueue.main.asyncAfter(deadline: .now() + 8, execute: timer)
        beginIfReady()
    }

    private func beginIfReady() {
        guard let command = active, phase == .idle, draining == nil else { return }
        switch central.state {
        case .poweredOn:
            if let stored = UserDefaults.standard.string(forKey: command.cacheKey),
               let id = UUID(uuidString: stored),
               let remembered = central.retrievePeripherals(withIdentifiers: [id]).first {
                connect(remembered, name: remembered.name)
                DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in
                    guard let self, self.active?.id == command.id, self.phase == .connecting,
                          self.peripheral === remembered else { return }
                    self.retryWithScan()
                }
            } else {
                scan()
            }
        case .unknown, .resetting:
            break
        default:
            finish(error: "Bluetooth is \(stateName).")
        }
    }

    private func scan() {
        guard active != nil else { return }
        phase = .scanning
        // Unfiltered scans also find strips that advertise just their name.
        central.scanForPeripherals(withServices: nil)
    }

    private func connect(_ device: CBPeripheral, name: String?) {
        if central.isScanning { central.stopScan() }
        peripheral = device
        deviceName = name ?? "KeepSmile"
        device.delegate = self
        phase = .connecting
        if device.state == .connected {
            discoverServices(for: device)
        } else {
            central.connect(device)
        }
    }

    private func discoverServices(for device: CBPeripheral) {
        phase = .discovering
        device.discoverServices(Self.services)
    }

    private func retryWithScan() {
        guard let command = active, let device = peripheral else { return }
        UserDefaults.standard.removeObject(forKey: command.cacheKey)
        peripheral = nil
        deviceName = nil
        if device.state == .disconnected {
            scan()
        } else {
            // A scan must wait until CoreBluetooth finishes the canceled connection.
            phase = .scanning
            disconnect(device)
        }
    }

    private func disconnect(_ device: CBPeripheral, attempt: Int = 0) {
        draining = device
        central.cancelPeripheralConnection(device)
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in
            guard let self, self.draining?.identifier == device.identifier else { return }
            if device.state == .disconnected || attempt >= 3 {
                _ = self.releaseDraining(device)
            } else {
                self.disconnect(device, attempt: attempt + 1)
            }
        }
    }

    private func finish(error: String? = nil) {
        guard let command = active else { return }
        active = nil
        timeout?.cancel()
        timeout = nil
        if central.isScanning { central.stopScan() }

        var result: [String: Any] = ["ok": error == nil]
        result["deviceName"] = deviceName
        result["error"] = error
        if error != nil, let stuck = draining {
            _ = releaseDraining(stuck)
        }
        if let device = peripheral, device.state != .disconnected {
            disconnect(device)
        }
        peripheral = nil
        deviceName = nil
        characteristic = nil
        phase = .idle
        readyToWrite = false
        awaitingResponse = false
        command.complete(result)
        DispatchQueue.main.async { [weak self] in self?.startNext() }
    }

    private func scheduleNextFrame() {
        guard let id = active?.id else { return }
        // Leave a gap after the last frame too so it can leave the controller before disconnect.
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(30)) { [weak self] in
            guard let self, self.active?.id == id else { return }
            self.readyToWrite = true
            self.writeNextFrame()
        }
    }

    private func writeNextFrame() {
        guard phase == .writing, readyToWrite, !awaitingResponse,
              let command = active, let device = peripheral, let characteristic else { return }
        guard frameIndex < command.frames.count else {
            finish()
            return
        }
        if writeType == .withoutResponse && !device.canSendWriteWithoutResponse { return }

        let frame = command.frames[frameIndex]
        frameIndex += 1
        readyToWrite = false
        awaitingResponse = writeType == .withResponse
        device.writeValue(frame, for: characteristic, type: writeType)
        if !awaitingResponse { scheduleNextFrame() }
    }

    func centralManagerDidUpdateState(_ manager: CBCentralManager) {
        if manager.state == .poweredOn {
            beginIfReady()
        } else if manager.state != .unknown, manager.state != .resetting || phase != .idle {
            draining = nil
            finish(error: "Bluetooth is \(stateName).")
        }
    }

    func centralManager(_ manager: CBCentralManager, didDiscover device: CBPeripheral,
                        advertisementData: [String: Any], rssi: NSNumber) {
        guard phase == .scanning, let command = active, draining == nil else { return }
        let advertisedName = advertisementData[CBAdvertisementDataLocalNameKey] as? String
        let names = [advertisedName, device.name].compactMap { $0 }
        let prefixes = command.prefix.map { [$0] } ?? Self.knownPrefixes
        let matchedName = names.first { name in
            prefixes.contains { name.lowercased().hasPrefix($0.lowercased()) }
        }
        let services = advertisementData[CBAdvertisementDataServiceUUIDsKey] as? [CBUUID] ?? []
        guard matchedName != nil || (command.prefix == nil && services.contains(where: Self.services.contains)) else { return }
        connect(device, name: matchedName ?? names.first)
    }

    func centralManager(_ manager: CBCentralManager, didConnect device: CBPeripheral) {
        guard peripheral === device, phase == .connecting else { return }
        discoverServices(for: device)
    }

    func centralManager(_ manager: CBCentralManager, didFailToConnect device: CBPeripheral, error: Error?) {
        if releaseDraining(device) { return }
        guard peripheral === device, phase == .connecting else { return }
        if let key = active?.cacheKey, UserDefaults.standard.string(forKey: key) == device.identifier.uuidString {
            retryWithScan()
        } else {
            finish(error: error?.localizedDescription ?? "Could not connect to the light strip.")
        }
    }

    func centralManager(_ manager: CBCentralManager, didDisconnectPeripheral device: CBPeripheral, error: Error?) {
        if releaseDraining(device) { return }
        guard peripheral === device else { return }
        finish(error: error?.localizedDescription ?? "The light strip disconnected.")
    }

    private func releaseDraining(_ device: CBPeripheral) -> Bool {
        guard draining === device else { return false }
        draining = nil
        if phase == .scanning {
            scan()
        } else {
            beginIfReady()
        }
        return true
    }

    func peripheral(_ device: CBPeripheral, didDiscoverServices error: Error?) {
        guard peripheral === device, phase == .discovering else { return }
        guard error == nil, let service = device.services?.first(where: { Self.services.contains($0.uuid) }) else {
            finish(error: error?.localizedDescription ?? "KeepSmile service not found.")
            return
        }
        device.discoverCharacteristics(Self.characteristics, for: service)
    }

    func peripheral(_ device: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        guard peripheral === device, phase == .discovering, let command = active else { return }
        guard error == nil,
              let output = service.characteristics?.first(where: { Self.characteristics.contains($0.uuid) }) else {
            finish(error: error?.localizedDescription ?? "KeepSmile write characteristic not found.")
            return
        }
        if output.properties.contains(.writeWithoutResponse) {
            writeType = .withoutResponse
        } else if output.properties.contains(.write) {
            writeType = .withResponse
        } else {
            finish(error: "The KeepSmile characteristic cannot be written.")
            return
        }
        guard command.frames.allSatisfy({ $0.count <= device.maximumWriteValueLength(for: writeType) }) else {
            finish(error: "A BLE frame exceeds the maximum write length.")
            return
        }

        UserDefaults.standard.set(device.identifier.uuidString, forKey: command.cacheKey)
        characteristic = output
        phase = .writing
        frameIndex = 0
        readyToWrite = true
        writeNextFrame()
    }

    func peripheralIsReady(toSendWriteWithoutResponse device: CBPeripheral) {
        guard peripheral === device else { return }
        writeNextFrame()
    }

    func peripheral(_ device: CBPeripheral, didWriteValueFor output: CBCharacteristic, error: Error?) {
        guard peripheral === device, characteristic === output, awaitingResponse else { return }
        awaitingResponse = false
        if let error {
            finish(error: error.localizedDescription)
        } else {
            scheduleNextFrame()
        }
    }
}
