import CodexHostCore
import Combine
import Foundation

@MainActor
final class AppState: ObservableObject {
    let store: KeychainHostStore

    @Published private(set) var hosts: [HostProfile] = []
    @Published private(set) var pairingRevision = 0
    @Published var activeHostID: UUID?
    @Published var isShowingPairSheet = false
    @Published var repairHostID: UUID?
    @Published var repairSeedAddress: String = ""
    @Published var repairSeedName: String = ""

    init(store: KeychainHostStore = KeychainHostStore()) {
        self.store = store
        reloadHosts()
    }

    var activeHost: HostProfile? {
        guard let activeHostID else { return nil }
        return hosts.first { $0.id == activeHostID }
    }

    func reloadHosts() {
        hosts = store.list()
    }

    func openHost(_ id: UUID) {
        activeHostID = id
    }

    func closeSession() {
        activeHostID = nil
        reloadHosts()
    }

    func presentPairNewHost() {
        repairHostID = nil
        repairSeedAddress = ""
        repairSeedName = ""
        isShowingPairSheet = true
    }

    func presentRepairHost(_ id: UUID) {
        repairHostID = id
        if let host = store.get(id: id) {
            repairSeedAddress = host.relayV2?.buildUrl(
                entryOrigin: host.parsedOrigin ?? Origin.parse("https://app.chost.dev")!,
                key: nil,
                name: host.name
            ) ?? host.origin
            repairSeedName = host.name
        } else {
            repairSeedAddress = ""
            repairSeedName = ""
        }
        isShowingPairSheet = true
    }

    @discardableResult
    func savePairing(link: PairingLink, customName: String?) throws -> HostProfile {
        let saved = try store.upsert(from: link, customName: customName)
        reloadHosts()
        pairingRevision += 1
        activeHostID = saved.id
        isShowingPairSheet = false
        repairHostID = nil
        return saved
    }

    func renameHost(id: UUID, name: String) throws {
        _ = try store.rename(id: id, name: name)
        reloadHosts()
    }

    func deleteHost(id: UUID) async throws {
        try await store.delete(id: id)
        reloadHosts()
        if activeHostID == id {
            activeHostID = nil
        }
    }
}
