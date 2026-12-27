import Foundation

public struct ParsedContentRange: Equatable, Sendable {
    public let start: Int64
    public let end: Int64
    public let total: Int64

    public static func parse(_ header: String) -> ParsedContentRange? {
        let trimmed = header.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("bytes ") else { return nil }
        let rest = trimmed.dropFirst(6)
        let slashParts = rest.split(separator: "/", maxSplits: 2, omittingEmptySubsequences: false)
        guard slashParts.count == 2,
              let total = Int64(slashParts[1]), total > 0 else {
            return nil
        }
        let rangeParts = slashParts[0].split(separator: "-", maxSplits: 2, omittingEmptySubsequences: false)
        guard rangeParts.count == 2,
              let start = Int64(rangeParts[0]),
              let end = Int64(rangeParts[1]),
              start >= 0,
              start <= end,
              end < total else {
            return nil
        }
        return ParsedContentRange(start: start, end: end, total: total)
    }
}

public enum AudioRangeReadError: Error, Equatable, Sendable {
    case invalidRequest
    case accessLost(Int)
    case httpFailure(Int)
    case invalidContentRange
    case unexpectedOffset
    case ignoredRangeForNonZeroOffset
    case emptyBody
    case cancelled
}

/// Pure, testable chunk loop for `AVAssetResourceLoadingDataRequest` semantics:
/// fetches sequential start-based byte ranges until the full requested window or
/// resource EOF (when `requestsAllDataToEndOfResource` is true) is satisfied.
public enum AudioByteRangeReader {
    public static let defaultChunkBytes: Int64 = 512 * 1024

    public static func readRange(
        url: URL,
        startOffset: Int64,
        requestedLength: Int64,
        requestsAllDataToEndOfResource: Bool,
        chunkBytes: Int64 = defaultChunkBytes,
        transport: PublicHTTPTransport,
        onContentLength: @Sendable (Int64) -> Void,
        onChunk: @Sendable (Data) -> Void
    ) async throws {
        guard startOffset >= 0, chunkBytes > 0,
              (requestsAllDataToEndOfResource || requestedLength > 0) else {
            throw AudioRangeReadError.invalidRequest
        }

        var cursor = startOffset
        let explicitTargetEnd: Int64? = requestsAllDataToEndOfResource
            ? nil
            : (startOffset + requestedLength)
        var knownTotalLength: Int64?

        while true {
            if Task.isCancelled {
                throw AudioRangeReadError.cancelled
            }
            if let total = knownTotalLength, cursor >= total {
                break
            }
            if let targetEnd = explicitTargetEnd, cursor >= targetEnd {
                break
            }

            let remaining: Int64
            if let targetEnd = explicitTargetEnd {
                let cappedEnd = knownTotalLength.map { min(targetEnd, $0) } ?? targetEnd
                remaining = cappedEnd - cursor
            } else if let total = knownTotalLength {
                remaining = total - cursor
            } else {
                remaining = chunkBytes
            }
            if remaining <= 0 {
                break
            }

            let fetchLen = min(remaining, chunkBytes)
            let rangeEnd = cursor + fetchLen - 1
            let response = try await transport.get(
                url: url,
                accept: "audio/mpeg",
                range: "bytes=\(cursor)-\(rangeEnd)",
                timeoutSeconds: 20
            )
            if Task.isCancelled {
                throw AudioRangeReadError.cancelled
            }
            if response.statusCode == 404 || response.statusCode == 416 || response.statusCode == 403 {
                throw AudioRangeReadError.accessLost(response.statusCode)
            }

            if response.statusCode == 206 {
                guard let crHeader = response.header("Content-Range"),
                      let parsed = ParsedContentRange.parse(crHeader) else {
                    throw AudioRangeReadError.invalidContentRange
                }
                guard parsed.start == cursor else {
                    throw AudioRangeReadError.unexpectedOffset
                }
                let expectedBytes = Int(parsed.end - parsed.start + 1)
                guard !response.body.isEmpty, response.body.count == expectedBytes else {
                    throw AudioRangeReadError.emptyBody
                }
                if let prevTotal = knownTotalLength, prevTotal != parsed.total {
                    throw AudioRangeReadError.invalidContentRange
                }
                knownTotalLength = parsed.total
                onContentLength(parsed.total)

                let deliverCount: Int
                if let targetEnd = explicitTargetEnd {
                    deliverCount = min(response.body.count, Int(targetEnd - cursor))
                } else {
                    deliverCount = response.body.count
                }
                if deliverCount <= 0 { break }
                onChunk(deliverCount == response.body.count ? response.body : response.body.prefix(deliverCount))
                cursor += Int64(deliverCount)
                if parsed.end + 1 >= parsed.total {
                    break
                }
            } else if response.statusCode == 200 {
                // Only accept an un-ranged 200 if we asked from offset 0.
                guard cursor == 0 else {
                    throw AudioRangeReadError.ignoredRangeForNonZeroOffset
                }
                guard !response.body.isEmpty else {
                    throw AudioRangeReadError.emptyBody
                }
                let total = Int64(response.body.count)
                knownTotalLength = total
                onContentLength(total)
                let deliverCount = explicitTargetEnd.map { min(response.body.count, Int($0)) } ?? response.body.count
                if deliverCount > 0 {
                    onChunk(deliverCount == response.body.count ? response.body : response.body.prefix(deliverCount))
                }
                break
            } else {
                throw AudioRangeReadError.httpFailure(response.statusCode)
            }
        }
    }
}
