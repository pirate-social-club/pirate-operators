import Foundation

public struct PublicHTTPResponse: Sendable {
    public let statusCode: Int
    public let headers: [String: String]
    public let body: Data

    public init(statusCode: Int, headers: [String: String] = [:], body: Data) {
        self.statusCode = statusCode
        self.headers = headers
        self.body = body
    }

    public func header(_ name: String) -> String? {
        let lowered = name.lowercased()
        for (k, v) in headers where k.lowercased() == lowered {
            return v
        }
        return nil
    }
}

public protocol PublicHTTPTransport: Sendable {
    func get(
        url: URL,
        accept: String,
        range: String?,
        timeoutSeconds: TimeInterval
    ) async throws -> PublicHTTPResponse
}

private final class NoRedirectSessionDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        // Refuse every HTTP redirect. Pinned community endpoints must answer directly.
        completionHandler(nil)
    }
}

/// Ephemeral URLSession transport enforcing pinned HTTPS origin, zero cookies,
/// zero disk cache, and refusal of all 3xx redirects.
public final class PinnedURLSessionTransport: PublicHTTPTransport, @unchecked Sendable {
    public let pinned: PinnedCommunityIdentity
    private let session: URLSession
    private let delegate = NoRedirectSessionDelegate()

    public init(pinned: PinnedCommunityIdentity, configuration: URLSessionConfiguration? = nil) {
        self.pinned = pinned
        let cfg = configuration ?? URLSessionConfiguration.ephemeral
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.httpCookieStorage = nil
        cfg.urlCache = nil
        cfg.urlCredentialStorage = nil
        cfg.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        self.session = URLSession(configuration: cfg, delegate: delegate, delegateQueue: nil)
    }

    public static func originString(of url: URL) -> String? {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: true),
              components.scheme == "https",
              let host = components.host, !host.isEmpty,
              components.user == nil,
              components.password == nil else {
            return nil
        }
        return "https://\(host)" + (components.port.map { ":\($0)" } ?? "")
    }

    public func assertPinnedOrigin(_ url: URL) throws {
        guard Self.originString(of: url) == pinned.canonicalOrigin else {
            throw ListenerWireError.wrongOrigin
        }
    }

    public func get(
        url: URL,
        accept: String,
        range: String? = nil,
        timeoutSeconds: TimeInterval = 10
    ) async throws -> PublicHTTPResponse {
        try assertPinnedOrigin(url)
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: timeoutSeconds)
        request.httpMethod = "GET"
        request.setValue(accept, forHTTPHeaderField: "Accept")
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        if let range {
            request.setValue(range, forHTTPHeaderField: "Range")
        }

        let (data, rawResponse): (Data, URLResponse)
        do {
            (data, rawResponse) = try await session.data(for: request)
        } catch {
            throw ListenerWireError.networkFailure(error.localizedDescription)
        }

        guard let http = rawResponse as? HTTPURLResponse else {
            throw ListenerWireError.networkFailure("non_http_response")
        }
        if let finalURL = http.url, Self.originString(of: finalURL) != pinned.canonicalOrigin {
            throw ListenerWireError.wrongOrigin
        }
        if (300...399).contains(http.statusCode) {
            throw ListenerWireError.redirectRefused
        }
        var headerMap: [String: String] = [:]
        for (key, value) in http.allHeaderFields {
            if let k = key as? String, let v = value as? String {
                headerMap[k] = v
            }
        }
        return PublicHTTPResponse(statusCode: http.statusCode, headers: headerMap, body: data)
    }
}

public enum ListenerHTTPHelper {
    public static func extractServerErrorCode(_ data: Data) -> String? {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        return obj["error"] as? String
    }

    public static func requireOK(_ response: PublicHTTPResponse) throws -> Data {
        if (300...399).contains(response.statusCode) {
            throw ListenerWireError.redirectRefused
        }
        guard (200...299).contains(response.statusCode) else {
            throw ListenerWireError.httpStatus(
                response.statusCode,
                extractServerErrorCode(response.body)
            )
        }
        return response.body
    }
}
