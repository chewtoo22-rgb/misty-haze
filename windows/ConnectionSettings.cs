using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace MistyHaze;

/// <summary>
/// The Worker address and token. The token is encrypted with Windows DPAPI, so the file only
/// opens for this Windows account on this PC.
/// </summary>
public sealed record ConnectionSettings(string BaseUrl, string Token)
{
    private static readonly string FilePath = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "MistyHaze", "connection.json");

    private sealed record Saved(string BaseUrl, string Token);

    /// <summary>The saved connection. MISTY_API_URL fills in the address when none is saved.</summary>
    public static ConnectionSettings Load()
    {
        var baseUrl = "";
        var token = "";
        try
        {
            if (JsonSerializer.Deserialize<Saved>(File.ReadAllText(FilePath)) is { } saved)
            {
                baseUrl = saved.BaseUrl ?? "";
                if (!string.IsNullOrEmpty(saved.Token))
                    token = Encoding.UTF8.GetString(ProtectedData.Unprotect(Convert.FromBase64String(saved.Token), null, DataProtectionScope.CurrentUser));
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException or FormatException or CryptographicException)
        {
            // Nothing saved yet, or not readable by this account: the user is asked for it again.
        }
        if (baseUrl.Length == 0) baseUrl = Environment.GetEnvironmentVariable("MISTY_API_URL") ?? "";
        return new ConnectionSettings(baseUrl, token);
    }

    public void Save()
    {
        var sealedToken = Token.Length == 0
            ? ""
            : Convert.ToBase64String(ProtectedData.Protect(Encoding.UTF8.GetBytes(Token), null, DataProtectionScope.CurrentUser));
        Directory.CreateDirectory(Path.GetDirectoryName(FilePath)!);
        File.WriteAllText(FilePath, JsonSerializer.Serialize(new Saved(BaseUrl, sealedToken)));
    }

    // A record prints every property by default. Keep the token out of logs and the debugger.
    public override string ToString() => $"ConnectionSettings {{ BaseUrl = {BaseUrl} }}";
}
