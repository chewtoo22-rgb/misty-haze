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
/// server-sent events back, GET /api/history picks up an answer that was finished while the
/// connection was down, and POST /api/control stops a mission. The token only ever goes in the Authorization header.
/// </summary>
public sealed class MistyClient
{
    public const int MaxContent = 12000; // The Worker drops anything past this, so say so instead.

    // No redirects, so the token only goes to the address the user saved.
    private readonly HttpClient _http = new(new HttpClientHandler { AllowAutoRedirect = false }) { Timeout = Timeout.InfiniteTimeSpan };
    private static readonly TimeSpan CheckLimit = TimeSpan.FromSeconds(15);
    private static readonly TimeSpan RecoverLimit = TimeSpan.FromMinutes(2); // How long to look for the answer after a dropped connection.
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
        using var json = await GetJsonAsync(baseUrl, token, "/api/state");
        return Text(json.RootElement, "version") is { Length: > 0 } version ? version : throw NotMisty();
    }

    private async Task<JsonDocument> GetJsonAsync(string baseUrl, string token, string path)
    {
        using var limit = new CancellationTokenSource(CheckLimit);
        using var response = await CallAsync(HttpMethod.Get, baseUrl, token, path, null, "application/json", limit.Token);
        try { return JsonDocument.Parse(await response.Content.ReadAsStringAsync(limit.Token)); }
        catch (JsonException) { throw NotMisty(); }
        catch (Exception ex) when (ex is HttpRequestException or IOException or OperationCanceledException) { throw Unreachable(); }
    }

    /// <summary>The answer to a mission whose connection dropped, or null. The Worker finishes it and keeps it in the history.</summary>
    private async Task<string?> RecoverAsync(string baseUrl, string token, string runId, Action<string> onProgress, CancellationToken stop)
    {
        var until = DateTime.UtcNow + RecoverLimit;
        while (DateTime.UtcNow < until && !stop.IsCancellationRequested)
        {
            onProgress("CONNECTION LOST, GETTING YOUR ANSWER");
            try
            {
                // The state first: once it says the mission is over, the history is complete.
                using var state = await GetJsonAsync(baseUrl, token, "/api/state");
                using var saved = await GetJsonAsync(baseUrl, token, "/api/history");
                if (saved.RootElement.TryGetProperty("history", out var history) && history.ValueKind == JsonValueKind.Array)
                {
                    foreach (var item in history.EnumerateArray())
                        if (Text(item, "runId") == runId && Text(item, "role") == "assistant") return Text(item, "content");
                }
                var working = state.RootElement.TryGetProperty("live", out var live) && Text(live, "runId") == runId && Text(live, "status") is ("working" or "paused");
                if (!working) return null;
            }
            catch (MistyException ex) when (!ex.FixInSettings) { } // Still offline.
            catch (MistyException) { return null; }
            try { await Task.Delay(3000, stop); }
            catch (OperationCanceledException) { }
        }
        return null;
    }

    private async Task CancelAsync(string baseUrl, string token, string runId)
    {
        using var limit = new CancellationTokenSource(CheckLimit);
        try { using var _ = await CallAsync(HttpMethod.Post, baseUrl, token, "/api/control", JsonSerializer.Serialize(new { action = "cancel", runId }), "application/json", limit.Token); }
        catch (MistyException) { } // It may have finished already.
    }

    /// <summary>Sends one message and returns the full answer. onText gets the whole answer so far. Cancelling stop stops the mission.</summary>
    public async Task<string> AskAsync(string baseUrl, string token, string message, string mode, Action<string> onText, Action<string> onProgress, CancellationToken stop = default)
    {
        // The Worker has no mode field. It picks specialists from the words in the request, so
        // these openings bring in the coder and the planner.
        var content = mode switch { "code" => "Code task: ", "agent" => "Agent task, plan it step by step: ", _ => "" } + message.Trim();
        if (content.Length > MaxContent) throw new MistyException($"That message is too long. The limit is {MaxContent} characters.");

        using var idle = CancellationTokenSource.CreateLinkedTokenSource(stop);
        idle.CancelAfter(_idle);
        using var response = await CallAsync(HttpMethod.Post, baseUrl, token, "/api/stream", JsonSerializer.Serialize(new { content }), "text/event-stream", idle.Token);
        var runId = "";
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
                    runId = Text(item, "runId") ?? runId;
                    switch (Text(item, "type"))
                    {
                        case "token":
                            text.Append(Text(item, "content"));
                            onText(text.ToString());
                            break;
                        case "done":
                            var full = Text(item, "response") is { Length: > 0 } final ? final : text.ToString();
                            if (string.IsNullOrWhiteSpace(full)) throw new MistyException("Misty sent back an empty answer. Try again.");
                            if (item.TryGetProperty("truncated", out var cut) && cut.ValueKind == JsonValueKind.True) full += "\n\n(This answer reached its length limit. Ask Misty to continue.)";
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
                            text.Clear(); // A new try starts from the top.
                            onProgress("WRITING");
                            break;
                    }
                }
            }
        }
        catch (Exception ex) when (ex is HttpRequestException or IOException or OperationCanceledException) { }

        if (runId.Length > 0 && !stop.IsCancellationRequested && await RecoverAsync(baseUrl, token, runId, onProgress, stop) is { Length: > 0 } answer)
        {
            onText(answer);
            return answer;
        }
        if (stop.IsCancellationRequested)
        {
            if (runId.Length > 0) await CancelAsync(baseUrl, token, runId);
            throw new MistyException("Stopped.");
        }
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
            throw Unreachable();
        }

        if (response.IsSuccessStatusCode && response.Content.Headers.ContentType?.MediaType == expectedType) return response;
        using (response)
        {
            if (response.StatusCode == HttpStatusCode.Unauthorized) throw new MistyException("Misty Haze refused your token. Check it in Connection settings.", true);
            if (response.IsSuccessStatusCode || response.StatusCode == HttpStatusCode.NotFound || (int)response.StatusCode is >= 300 and < 400) throw NotMisty();
            throw new MistyException($"Misty Haze answered with an error ({(int)response.StatusCode}). Try again.");
        }
    }

    private static MistyException Unreachable() => new("Couldn't reach Misty Haze. Check your connection and the address.");

    private static MistyException NotMisty() => new("That address answered, but it isn't the Misty Haze app. Check it in Connection settings.", true);

    private static string? Text(JsonElement item, string name) =>
        item.ValueKind == JsonValueKind.Object && item.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;
}
