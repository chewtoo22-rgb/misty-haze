using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;

namespace MistyHaze;

/// <summary>An error whose message is safe to show, with whether Connection settings can fix it.</summary>
public sealed class MistyException(string message, bool fixInSettings = false) : Exception(message)
{
    public bool FixInSettings { get; } = fixInSettings;
}

/// <summary>
/// Talks to the live Misty Haze Worker (src/worker.js). Matches public/shared/misty-client.js:
/// GET /api/state checks the address and token, POST /api/stream sends {content} and streams
/// server-sent events back. The token only ever goes in the Authorization header.
/// </summary>
public sealed class MistyClient
{
    public const int MaxContent = 12000; // The Worker drops anything past this, so say so instead.

    // No redirects, so the token only goes to the address the user saved.
    private readonly HttpClient _http = new(new HttpClientHandler { AllowAutoRedirect = false }) { Timeout = Timeout.InfiniteTimeSpan };
    private readonly TimeSpan _idle;

    /// <param name="idle">How long to wait with nothing received. The Worker sends a heartbeat every 8 s.</param>
    public MistyClient(TimeSpan? idle = null) => _idle = idle ?? TimeSpan.FromSeconds(45);

    /// <summary>Turns what the user typed into an origin such as https://misty-haze.example.workers.dev</summary>
    public static string NormalizeBaseUrl(string? input)
    {
        var raw = (input ?? "").Trim();
        if (raw.Length == 0) throw new MistyException("Add your Misty Haze address in Connection settings first.", true);
        if (!raw.Contains("://")) raw = "https://" + raw;
        if (!Uri.TryCreate(raw, UriKind.Absolute, out var uri) || uri.Host.Length == 0 || (uri.Scheme != Uri.UriSchemeHttps && uri.Scheme != Uri.UriSchemeHttp))
            throw new MistyException("That address isn't a valid web address.", true);
        if (uri.Scheme == Uri.UriSchemeHttp && uri.Host is not ("localhost" or "127.0.0.1"))
            throw new MistyException("Use an https:// address, so your token isn't sent in the clear.", true);
        return $"{uri.Scheme}://{uri.Authority}";
    }

    public static string NormalizeToken(string? input)
    {
        var token = (input ?? "").Trim();
        if (token.Length == 0) throw new MistyException("Add your token in Connection settings first.", true);
        if (token.Any(c => c is < '!' or > '~')) throw new MistyException("That token has spaces or characters a token can't have. Paste it again.", true);
        return token;
    }

    /// <summary>Checks the address and token without starting a mission. Returns the Worker's version.</summary>
    public async Task<string> CheckAsync(string baseUrl, string token)
    {
        using var idle = new CancellationTokenSource(_idle);
        using var response = await CallAsync(HttpMethod.Get, baseUrl, token, "/api/state", null, "application/json", idle.Token);
        try
        {
            using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(idle.Token));
            if (Text(json.RootElement, "version") is { Length: > 0 } version) return version;
        }
        catch (Exception ex) when (ex is JsonException or HttpRequestException or IOException or OperationCanceledException) { }
        throw NotMisty();
    }

    /// <summary>Sends one message and returns the full answer. onText gets the whole answer so far.</summary>
    public async Task<string> AskAsync(string baseUrl, string token, string message, string mode, Action<string> onText, Action<string> onProgress)
    {
        // The Worker has no mode field. It picks specialists from the words in the request, so
        // these openings bring in the coder and the planner.
        var content = mode switch { "code" => "Code task: ", "agent" => "Agent task, plan it step by step: ", _ => "" } + message.Trim();
        if (content.Length > MaxContent) throw new MistyException($"That message is too long. The limit is {MaxContent} characters.");

        using var idle = new CancellationTokenSource(_idle);
        using var response = await CallAsync(HttpMethod.Post, baseUrl, token, "/api/stream", JsonSerializer.Serialize(new { content }), "text/event-stream", idle.Token);
        var text = new StringBuilder();
        try
        {
            await using var stream = await response.Content.ReadAsStreamAsync(idle.Token);
            using var reader = new StreamReader(stream);
            while (await reader.ReadLineAsync(idle.Token) is { } line)
            {
                idle.CancelAfter(_idle);
                if (!line.StartsWith("data:", StringComparison.Ordinal)) continue;
                JsonDocument json;
                try { json = JsonDocument.Parse(line[5..]); }
                catch (JsonException) { continue; } // Not one of the Worker's events.
                using (json)
                {
                    var item = json.RootElement;
                    switch (Text(item, "type"))
                    {
                        case "token":
                            text.Append(Text(item, "content"));
                            onText(text.ToString());
                            break;
                        case "done":
                            var full = Text(item, "response") is { Length: > 0 } final ? final : text.ToString();
                            if (string.IsNullOrWhiteSpace(full)) throw new MistyException("Misty sent back an empty answer. Try again.");
                            onText(full);
                            return full;
                        case "error":
                            throw new MistyException("Misty Haze hit an error while answering. Try again.");
                        case "status":
                            onProgress("WORKING");
                            break;
                        case "research":
                            onProgress("THINKING");
                            break;
                        case "browser" when Text(item, "status") == "loading":
                            onProgress("READING A WEB PAGE");
                            break;
                        case "mesh":
                            onProgress("SPECIALISTS WORKING");
                            break;
                        case "specialist":
                            onProgress("PUTTING IT TOGETHER");
                            break;
                        case "stream_start":
                            onProgress("WRITING");
                            break;
                    }
                }
            }
        }
        catch (Exception ex) when (ex is HttpRequestException or IOException or OperationCanceledException) { }
        throw new MistyException("The connection dropped before Misty finished. Try again.");
    }

    private async Task<HttpResponseMessage> CallAsync(HttpMethod method, string baseUrl, string token, string path, string? body, string expectedType, CancellationToken cancel)
    {
        using var request = new HttpRequestMessage(method, NormalizeBaseUrl(baseUrl) + path);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", NormalizeToken(token));
        if (body is not null) request.Content = new StringContent(body, Encoding.UTF8, "application/json");

        HttpResponseMessage response;
        try { response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancel); }
        catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException)
        {
            throw new MistyException("Couldn't reach Misty Haze. Check your connection and the address.");
        }

        if (response.IsSuccessStatusCode && response.Content.Headers.ContentType?.MediaType == expectedType) return response;
        using (response)
        {
            if (response.StatusCode == HttpStatusCode.Unauthorized) throw new MistyException("Misty Haze refused your token. Check it in Connection settings.", true);
            if (response.IsSuccessStatusCode || response.StatusCode == HttpStatusCode.NotFound || (int)response.StatusCode is >= 300 and < 400) throw NotMisty();
            throw new MistyException($"Misty Haze answered with an error ({(int)response.StatusCode}). Try again.");
        }
    }

    private static MistyException NotMisty() => new("That address answered, but it isn't the Misty Haze app. Check it in Connection settings.", true);

    private static string? Text(JsonElement item, string name) =>
        item.ValueKind == JsonValueKind.Object && item.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;
}
