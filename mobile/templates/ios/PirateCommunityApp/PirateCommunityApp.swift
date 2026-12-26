import PirateListenerCore
import SwiftUI

@main
struct PirateCommunityApp: App {
    private let bootResult: Result<AppViewModel, Error>

    init() {
        do {
            guard let configUrl = Bundle.main.url(
                forResource: "community-app-config",
                withExtension: "json"
            ) else {
                throw ListenerWireError.invalidConfig("missing_community_app_config")
            }
            let data = try Data(contentsOf: configUrl)
            let config = try MobileAppConfig.decode(from: data)
            let pinned = try config.pinnedIdentity()
            self.bootResult = .success(AppViewModel(config: config, pinned: pinned))
        } catch {
            self.bootResult = .failure(error)
        }
    }

    var body: some Scene {
        WindowGroup {
            switch bootResult {
            case .success(let viewModel):
                CommunityHomeView(viewModel: viewModel)
                    .preferredColorScheme(.dark)
                    .onOpenURL { url in
                        Task { await viewModel.handleIncomingURL(url) }
                    }
            case .failure(let error):
                VStack(spacing: 12) {
                    Image(systemName: "exclamationmark.octagon")
                        .font(.largeTitle)
                        .foregroundStyle(.red)
                    Text("Community configuration error")
                        .font(.headline)
                    Text(error.localizedDescription)
                        .font(.caption.monospaced())
                        .multilineTextAlignment(.center)
                }
                .padding(24)
            }
        }
    }
}
