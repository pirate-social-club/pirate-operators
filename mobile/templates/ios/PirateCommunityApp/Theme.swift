import PirateListenerCore
import SwiftUI

struct CommunityTheme {
    let accent: Color
    let background: Color
    let surface: Color
    let foreground: Color

    init(config: MobileAppConfig.Theme) {
        self.accent = Color(hex: config.accentHex) ?? .orange
        self.background = Color(hex: config.backgroundHex) ?? .black
        self.surface = Color(hex: config.surfaceHex) ?? Color(white: 0.1)
        self.foreground = Color(hex: config.foregroundHex) ?? .white
    }
}

extension Color {
    init?(hex: String) {
        let cleaned = hex.trimmingCharacters(in: .whitespacesAndNewlines)
        guard cleaned.count == 7, cleaned.hasPrefix("#"),
              let value = UInt32(cleaned.dropFirst(), radix: 16) else {
            return nil
        }
        let r = Double((value >> 16) & 0xFF) / 255.0
        let g = Double((value >> 8) & 0xFF) / 255.0
        let b = Double(value & 0xFF) / 255.0
        self.init(.sRGB, red: r, green: g, blue: b, opacity: 1.0)
    }
}

func formatTrackTime(_ seconds: Double) -> String {
    guard seconds.isFinite, seconds >= 0 else { return "0:00" }
    let total = Int(seconds.rounded(.down))
    let mins = total / 60
    let secs = total % 60
    return String(format: "%d:%02d", mins, secs)
}
