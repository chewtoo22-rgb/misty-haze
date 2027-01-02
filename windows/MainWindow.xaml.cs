using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;

namespace MistyHaze;

public partial class MainWindow : Window
{
    private readonly MistyClient _client = new();
    private string _mode = "chat";
    private CancellationTokenSource? _request; // Set while Misty is working.
    private DateTime _sentAt;

    public MainWindow()
    {
        InitializeComponent();
        SelectMode("chat");
        PromptBox.Focus();
    }

    private void Chat_Click(object sender, RoutedEventArgs e) => SelectMode("chat");
    private void Code_Click(object sender, RoutedEventArgs e) => SelectMode("code");
    private void Agent_Click(object sender, RoutedEventArgs e) => SelectMode("agent");

    private void Settings_Click(object sender, RoutedEventArgs e) => OpenSettings();

    private void OpenSettings(string note = "") => new SettingsWindow(_client, note) { Owner = this }.ShowDialog();

    private void SelectMode(string mode)
    {
        _mode = mode;
        ChatButton.BorderBrush = mode == "chat" ? (Brush)FindResource("Accent") : new SolidColorBrush(Color.FromRgb(48,45,67));
        CodeButton.BorderBrush = mode == "code" ? (Brush)FindResource("Accent") : new SolidColorBrush(Color.FromRgb(48,45,67));
        AgentButton.BorderBrush = mode == "agent" ? (Brush)FindResource("Accent") : new SolidColorBrush(Color.FromRgb(48,45,67));
        PromptBox.ToolTip = mode == "code" ? "Describe code to build or fix" : mode == "agent" ? "Describe a computer task" : "Ask Misty anything";
    }

    // While Misty is working the send button is a stop button.
    private async void Send_Click(object sender, RoutedEventArgs e)
    {
        if (_request is null) await SendAsync();
        else if (DateTime.UtcNow - _sentAt > TimeSpan.FromMilliseconds(600)) _request.Cancel(); // A double click on Send is not a stop.
    }

    private async void Prompt_PreviewKeyDown(object sender, KeyEventArgs e)
    {
        if (e.Key == Key.Enter && Keyboard.Modifiers != ModifierKeys.Shift)
        {
            e.Handled = true;
            await SendAsync();
        }
    }

    private async Task SendAsync()
    {
        if (_request is not null) return;
        var prompt = PromptBox.Text.Trim();
        if (prompt.Length == 0) return;

        using var request = new CancellationTokenSource();
        _request = request;
        _sentAt = DateTime.UtcNow;
        SendButton.Content = "STOP  ■";
        StatusText.Text = "● THINKING";
        StatusText.Foreground = (Brush)FindResource("Accent");
        PromptBox.Clear();
        AddBubble("YOU", prompt, false);
        var assistant = AddBubble("MISTY", "", true);

        try
        {
            var connection = ConnectionSettings.Load();
            await _client.AskAsync(connection.BaseUrl, connection.Token, prompt, _mode,
                text => { assistant.Text = text; ConversationScroll.ScrollToEnd(); },
                progress => StatusText.Text = $"● {progress}", request.Token);
        }
        catch (MistyException ex)
        {
            assistant.Text = assistant.Text.Length > 0 ? $"{assistant.Text}\n\n{ex.Message}" : ex.Message;
            PutBack(prompt);
            if (ex.FixInSettings) OpenSettings(ex.Message);
        }
        catch (Exception)
        {
            assistant.Text = "Something went wrong in the app. Try again.";
            PutBack(prompt);
        }
        finally
        {
            _request = null;
            SendButton.Content = "SEND  ➜";
            StatusText.Text = "● READY";
            StatusText.Foreground = (Brush)FindResource("Accent2");
            PromptBox.Focus();
        }
    }

    /// <summary>Puts a message that wasn't answered back in the box, unless something new is typed there.</summary>
    private void PutBack(string prompt)
    {
        if (PromptBox.Text.Length > 0) return;
        PromptBox.Text = prompt;
        PromptBox.CaretIndex = prompt.Length;
    }

    private TextBlock AddBubble(string speaker, string text, bool assistant)
    {
        WelcomeText.Visibility = Visibility.Collapsed;
        var panel = new StackPanel { Margin = new Thickness(4, 0, 4, 16) };
        panel.Children.Add(new TextBlock { Text = speaker, FontSize = 10, Foreground = assistant ? (Brush)FindResource("Accent2") : (Brush)FindResource("Muted"), Margin = new Thickness(3, 0, 0, 5) });
        var bubble = new TextBlock { Text = text, FontSize = 15, TextWrapping = TextWrapping.Wrap, Background = assistant ? (Brush)FindResource("Panel2") : new SolidColorBrush(Color.FromRgb(28,26,40)), Padding = new Thickness(13), MaxWidth = 780 };
        panel.Children.Add(bubble);
        Conversation.Children.Add(panel);
        ConversationScroll.ScrollToEnd();
        return bubble;
    }
}
