using System.IO;
using System.Security.Cryptography;
using System.Windows;

namespace MistyHaze;

public partial class SettingsWindow : Window
{
    private readonly MistyClient _client;

    public SettingsWindow(MistyClient client, string note = "")
    {
        InitializeComponent();
        _client = client;
        var saved = ConnectionSettings.Load();
        AddressBox.Text = saved.BaseUrl;
        TokenBox.Password = saved.Token;
        NoteText.Text = note;
        AddressBox.Focus();
    }

    private async void Save_Click(object sender, RoutedEventArgs e)
    {
        SaveButton.IsEnabled = false;
        NoteText.Text = "Checking…";
        try
        {
            var settings = new ConnectionSettings(MistyClient.NormalizeBaseUrl(AddressBox.Text), MistyClient.NormalizeToken(TokenBox.Password));
            if (!TrySave(settings)) return;
            AddressBox.Text = settings.BaseUrl;
            NoteText.Text = $"Connected to Misty Haze {await _client.CheckAsync(settings.BaseUrl, settings.Token)}.";
        }
        catch (MistyException ex)
        {
            NoteText.Text = ex.Message;
        }
        finally
        {
            SaveButton.IsEnabled = true;
        }
    }

    private void Forget_Click(object sender, RoutedEventArgs e)
    {
        TokenBox.Clear();
        if (TrySave(ConnectionSettings.Load() with { Token = "" })) NoteText.Text = "Token removed from this PC.";
    }

    private bool TrySave(ConnectionSettings settings)
    {
        try
        {
            settings.Save();
            return true;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or CryptographicException)
        {
            NoteText.Text = "Windows couldn't save these settings.";
            return false;
        }
    }
}
